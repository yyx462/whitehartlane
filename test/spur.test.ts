import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { acpRuntime, type AgentRuntime } from "../src/runtime.ts"
import { parseSpurToml, runSpur, type SpurSpec } from "../src/spur.ts"
import { openStore } from "../src/store.ts"

const fakeAgentPath = resolve(dirname(fileURLToPath(import.meta.url)), "fake-acp-agent.mjs")

test("spur parses TOML strictly, runs all 4 topologies, scales by effort, and revises live on red check", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-spur-"))
  const store = openStore(":memory:")
  try {
    assert.throws(() => parseSpurToml(`[spur]\nname = "x"\nbad = 1\n[[stage]]\nid = "g"\ntopology = "gate"\nrun = "true"\n`), /unknown field "bad"/)

    const spec: SpurSpec = {
      name: "all-four",
      agent: "custom",
      command: ["node", fakeAgentPath],
      fallback_models: [],
      effort: "medium",
      max_rounds: 2,
      slots: 2,
      deadline_s: 30,
      mode: "readonly",
      roots: [],
      stages: [
        { id: "g1", topology: "gate", run: "echo gate-ok" },
        { id: "s1", topology: "solo", brief: "[TEST_CHECK_REVISE] produce GOOD", check: "grep -q GOOD \"$WHL_OUTPUT_FILE\"" },
        {
          id: "p1",
          topology: "parallel",
          units: [
            { id: "u1", min_effort: "low", brief: "unit 1" },
            { id: "u2", min_effort: "medium", brief: "unit 2" },
            { id: "u3", min_effort: "high", brief: "unit 3 skipped on medium" },
          ],
        },
        {
          id: "e1",
          topology: "exchange",
          members: [
            { name: "a", brief: "[TEST_EXCHANGE_A]", initiates: true },
            { name: "b", brief: "[TEST_EXCHANGE_B]" },
          ],
          check: "grep -q agreed \"$WHL_OUTPUT_FILE\"",
        },
      ],
    }

    const res = await runSpur(store, spec, { repo, effort: "medium" }, { runtimeFactory: () => acpRuntime })
    assert.equal(res.ok, true, res.reason)
    assert.equal(res.outputs.s1, "GOOD")
    assert.ok(res.outputs["p1.u1"])
    assert.ok(res.outputs["p1.u2"])
    assert.equal(res.outputs["p1.u3"], undefined)
    assert.match(res.outputs["e1.a"], /STOP: agreed/)
    assert.ok(store.listEvents(res.runId).some((e) => e.kind === "check_revise"))
  } finally {
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})

test("parallel lenses that keep streaming past the deadline are not cut (r-40cb1d3b)", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-spur-watchdog-"))
  const store = openStore(":memory:")
  try {
    // Both lenses stream a thought chunk every 40 ms for 1.5x the 1 s deadline: the shape of every timed-out
    // review, where one fixed wall-clock timer cancelled two working lenses and failed the whole stage.
    const res = await runSpur(store, {
      name: "lenses", agent: "custom", command: ["node", fakeAgentPath], fallback_models: [], effort: "medium",
      max_rounds: 1, slots: 3, deadline_s: 1, mode: "readonly", roots: [],
      stages: [{
        id: "lenses", topology: "parallel",
        units: [
          { id: "correctness", brief: "[TEST_STREAM:1500:40] lens" },
          { id: "tests", brief: "[TEST_STREAM:1500:40] lens" },
        ],
      }],
    }, { repo }, { runtimeFactory: () => acpRuntime })
    assert.equal(res.ok, true, res.reason)
    assert.deepEqual(res.outputs, { "lenses.correctness": "streamed", "lenses.tests": "streamed" })
    assert.ok(!store.listEvents(res.runId).some((e) => e.kind === "error"))
  } finally {
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})

test("spur model fallback ladder switches on runtime start failure", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-spur-fb-"))
  const store = openStore(":memory:")
  const tried: Array<string | undefined> = []
  const fakeRt: AgentRuntime = {
    async start(opts) {
      tried.push(opts.model)
      if (opts.model === "bad/model") throw new Error("provider 429")
      return {
        sessionId: "s-fb",
        sessionMode: "new",
        async prompt() { return { text: "ok", stopReason: "end_turn" } },
        async stop() {},
      }
    },
  }
  try {
    const res = await runSpur(store, {
      name: "fb",
      agent: "opencode",
      model: "bad/model",
      fallback_models: ["cheap/flash"],
      effort: "low",
      max_rounds: 1,
      slots: 1,
      deadline_s: 10,
      mode: "readonly",
      roots: [],
      stages: [{ id: "s1", topology: "solo", brief: "hi" }],
    }, { repo }, { runtimeFactory: () => fakeRt })
    assert.equal(res.ok, true)
    assert.equal(res.modelUsed, "cheap/flash")
    assert.deepEqual(tried, ["bad/model", "cheap/flash"])
  } finally {
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})

test("exchange parses markdown/case TO:/STOP:, avoids turn-0 brief doubling, and fails on max_turns without STOP", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-spur-ex-"))
  const store = openStore(":memory:")
  const seenPrompts: Record<string, string[]> = { a: [], b: [], c: [] }
  const replies: Record<string, string[]> = {
    a: ["Example:\n```txt\nSTOP: ignore me\n```\n**TO:B:** go to b", "Final\n`STOP:` all done"],
    b: ["- **TO:c:** handoff to c"],
    c: ["STOP: premature ignored\nTO:A: back to a"],
  }
  const fakeRt: AgentRuntime = {
    async start(opts) {
      const who = opts.brief.includes("MEMBER_A") ? "a" : opts.brief.includes("MEMBER_B") ? "b" : "c"
      return {
        sessionId: `s-${who}`,
        sessionMode: "new",
        async prompt(text) {
          seenPrompts[who].push(text)
          const next = replies[who].shift() ?? "TO:a: loop"
          return { text: next, stopReason: "end_turn" }
        },
        async stop() {},
      }
    },
  }
  try {
    const res = await runSpur(store, {
      name: "ex-3",
      agent: "opencode",
      fallback_models: [],
      effort: "medium",
      max_rounds: 2,
      slots: 3,
      deadline_s: 10,
      mode: "worktree",
      roots: [],
      stages: [{
        id: "ex",
        topology: "exchange",
        preamble: "PREAMBLE",
        max_turns: 6,
        members: [
          { name: "a", brief: "MEMBER_A", initiates: true },
          { name: "b", brief: "MEMBER_B" },
          { name: "c", brief: "MEMBER_C" },
        ],
      }],
    }, { repo }, { runtimeFactory: () => fakeRt })
    assert.equal(res.ok, true, res.reason)
    assert.equal(seenPrompts.a[0], "PREAMBLE\n\nMEMBER_A")
    assert.equal(seenPrompts.b.length, 1)
    assert.equal(seenPrompts.c.length, 1)

    const stallRes = await runSpur(store, {
      name: "ex-stall",
      agent: "opencode",
      fallback_models: [],
      effort: "medium",
      max_rounds: 1,
      slots: 2,
      deadline_s: 10,
      mode: "readonly",
      roots: [],
      stages: [{
        id: "ex",
        topology: "exchange",
        max_turns: 2,
        members: [
          { name: "a", brief: "MEMBER_A", initiates: true },
          { name: "b", brief: "MEMBER_B" },
        ],
      }],
    }, { repo }, { runtimeFactory: () => fakeRt })
    assert.equal(stallRes.ok, false)
    assert.match(stallRes.reason ?? "", /max_turns/)
  } finally {
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})
