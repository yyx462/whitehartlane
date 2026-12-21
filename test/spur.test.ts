import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { acpRuntime, type AgentRuntime } from "../src/runtime.ts"
import { parseSpurToml, runSpur, type SpurSpec } from "../src/spur.ts"
import { openStore } from "../src/store.ts"

const fakeAgentPath = resolve(dirname(fileURLToPath(import.meta.url)), "fake-acp-agent.mjs")
process.env.WHL_MODELS = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures", "models.toml")

test("spur parses TOML strictly, runs all 4 topologies, scales by effort, revises live on red check, and records the model each unit ran on", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-spur-"))
  const store = openStore(":memory:")
  try {
    assert.throws(() => parseSpurToml(`[spur]\nname = "x"\nbad = 1\n[[stage]]\nid = "g"\ntopology = "gate"\nrun = "true"\n`), /unknown field "bad"/)

    const spec: SpurSpec = {
      name: "all-four",
      agent: "custom",
      command: ["node", fakeAgentPath],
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
    assert.deepEqual(res.modelsUsed, ["big/one"])
    assert.equal(store.listEvents(res.runId).filter((e) => e.kind === "model").length, 5)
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
      name: "lenses", agent: "custom", command: ["node", fakeAgentPath], effort: "medium",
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

type Behavior = { startFails?: string[]; promptDiesOnce?: string; promptAlwaysDies?: boolean }

function ladderRuntime(behavior: Behavior, log: string[] = []) {
  const tried: string[] = []
  const runtime: AgentRuntime = {
    async start(opts) {
      tried.push(opts.model!)
      if (behavior.startFails?.includes(opts.model!)) throw new Error("provider 429")
      let n = 0
      return {
        sessionId: `s-${opts.model}`,
        sessionMode: "new" as const,
        async prompt(text: string) {
          n++
          log.push(`${opts.model}:${text.split("\n")[0]}`)
          if (behavior.promptAlwaysDies || (behavior.promptDiesOnce === opts.model && n === 1)) throw new Error("ACP prompt timed out after 360000ms of silence")
          return { text: "ok", stopReason: "end_turn" }
        },
        async stop() {},
      }
    },
  }
  return { runtime, tried }
}

const SOLO = { name: "fb", agent: "custom", level: "thinking" as const, effort: "medium" as const, max_rounds: 1, slots: 1, deadline_s: 10, mode: "readonly" as const, roots: [] as string[] }
const solo = () => ({ ...SOLO, stages: [{ id: "s1", topology: "solo" as const, brief: "hi" }] })

test("a spur names a level, never a model: the ladder walks past a start failure and past a dead prompt, and stops honestly when empty", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-spur-fb-"))
  const store = openStore(":memory:")
  try {
    const onStart = ladderRuntime({ startFails: ["big/one"] })
    const r1 = await runSpur(store, solo(), { repo }, { runtimeFactory: () => onStart.runtime })
    assert.equal(r1.ok, true, r1.reason)
    assert.deepEqual(onStart.tried, ["big/one", "big/two"])
    assert.deepEqual(r1.modelsUsed, ["big/two"])
    assert.deepEqual(ladderEvents(store, r1.runId), ["model_fallback:big/one", "model:big/two"])

    const log: string[] = []
    const onPrompt = ladderRuntime({ promptDiesOnce: "big/one" }, log)
    const r2 = await runSpur(store, solo(), { repo }, { runtimeFactory: () => onPrompt.runtime })
    assert.equal(r2.ok, true, r2.reason)
    assert.deepEqual(onPrompt.tried, ["big/one", "big/two"])
    assert.deepEqual(r2.modelsUsed, ["big/one", "big/two"])
    assert.deepEqual(log, ["big/one:hi", "big/two:hi"], "the dead prompt is resent on the next rung")
    assert.deepEqual(ladderEvents(store, r2.runId), ["model:big/one", "model_fallback:big/one", "model:big/two"])

    const dead = ladderRuntime({ promptAlwaysDies: true })
    const r3 = await runSpur(store, solo(), { repo }, { runtimeFactory: () => dead.runtime })
    assert.equal(r3.ok, false)
    assert.match(r3.reason!, /all 2 thinking models failed for custom \(big\/one > big\/two\): ACP prompt timed out after 360000ms of silence — see: whl models/)
    assert.equal(store.getRun(r3.runId)?.status, "failed")

    const unnamed = await runSpur(store, { ...solo(), agent: "nope" }, { repo }, { runtimeFactory: () => dead.runtime })
    assert.match(unnamed.reason!, /no \[agents\.nope\] table for agent "nope" — add one, or use an agent that has it: custom, opencode/)
    assert.deepEqual(dead.tried, ["big/one", "big/two"], "an agent without a ladder starts nothing")
  } finally {
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})

function ladderEvents(store: ReturnType<typeof openStore>, runId: string) {
  return store.listEvents(runId)
    .filter((e) => e.kind === "model" || e.kind === "model_fallback")
    .map((e) => `${e.kind}:${(e.payload as { model: string }).model}`)
}

test("end to end through the real ACP runtime: a rung the agent rejects is skipped and the next rung answers", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-spur-acp-ladder-"))
  const store = openStore(":memory:")
  const file = join(repo, "models.toml")
  const before = process.env.WHL_MODELS
  writeFileSync(file, '[agents.custom]\nthinking = ["bad/model", "big/two"]\nsimple = ["cheap/flash"]\n')
  process.env.WHL_MODELS = file
  try {
    const res = await runSpur(store, {
      ...solo(), command: ["node", fakeAgentPath],
      stages: [{ id: "s1", topology: "solo", brief: "hello ladder" }],
    }, { repo }, { runtimeFactory: () => acpRuntime })
    assert.equal(res.ok, true, res.reason)
    assert.equal(res.outputs.s1, "echo:hello ladder;turns:1")
    assert.deepEqual(res.modelsUsed, ["big/two"])
    assert.deepEqual(ladderEvents(store, res.runId), ["model_fallback:bad/model", "model:big/two"])
    assert.match((store.listEvents(res.runId).find((e) => e.kind === "model_fallback")!.payload as { error: string }).error, /model not found: bad\/model/)
  } finally {
    if (before === undefined) delete process.env.WHL_MODELS
    else process.env.WHL_MODELS = before
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})

test("level resolves unit > stage > run > effort default, and a direct model id is refused at every depth", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-spur-level-"))
  const store = openStore(":memory:")
  try {
    const pins = ladderRuntime({})
    const res = await runSpur(store, {
      ...SOLO, level: undefined,
      stages: [{
        id: "p", topology: "parallel", level: "thinking",
        units: [{ id: "cheap", brief: "a", level: "simple" }, { id: "deep", brief: "b" }],
      }],
    }, { repo, effort: "low" }, { runtimeFactory: () => pins.runtime })
    assert.equal(res.ok, true, res.reason)
    assert.deepEqual(pins.tried, ["cheap/flash", "big/one"], "unit level beats stage level; stage level beats the effort default")

    const byEffort = ladderRuntime({})
    await runSpur(store, { ...solo(), level: undefined }, { repo, effort: "low" }, { runtimeFactory: () => byEffort.runtime })
    assert.deepEqual(byEffort.tried, ["cheap/flash"], "effort low defaults to simple")

    const byFlag = ladderRuntime({})
    await runSpur(store, { ...solo(), level: "simple" }, { repo, level: "thinking" }, { runtimeFactory: () => byFlag.runtime })
    assert.deepEqual(byFlag.tried, ["big/one"], "--level beats [spur].level")

    const refusal = /refuses direct model ids/
    assert.throws(() => parseSpurToml(`[spur]\nname = "x"\nmodel = "zhipuai-coding-plan/glm-5.3"\n[[stage]]\nid = "g"\ntopology = "gate"\nrun = "true"\n`), refusal)
    assert.throws(() => parseSpurToml(`[spur]\nname = "x"\n[[stage]]\nid = "p"\ntopology = "parallel"\n[[stage.units]]\nid = "u"\nbrief = "b"\nfallback_models = ["a/b"]\n`), refusal)
    assert.throws(() => parseSpurToml(`[spur]\nname = "x"\nlevel = "glm-5.3"\n[[stage]]\nid = "g"\ntopology = "gate"\nrun = "true"\n`), refusal)
    await assert.rejects(runSpur(store, { ...solo(), model: "a/b" } as never, { repo }), refusal)
    await assert.rejects(runSpur(store, solo(), { repo, fallback_models: ["a/b"] } as never), refusal)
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

test("exchange delivers fenced material, honours a mid-line STOP only on a green check, and grades a spent turn cap", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-spur-hs-"))
  const store = openStore(":memory:")
  const seen: Record<string, string[]> = { a: [], b: [] }
  let scripted: Record<string, string[]> = {}
  const fakeRt: AgentRuntime = {
    async start(opts) {
      const who = opts.brief.includes("MEMBER_A") ? "a" : "b"
      return {
        sessionId: `s-${who}`,
        sessionMode: "new",
        async prompt(text) {
          seen[who].push(text)
          return { text: scripted[who].shift() ?? "TO:a: loop", stopReason: "end_turn" }
        },
        async stop() {},
      }
    },
  }
  const spec = (name: string, check?: string, maxTurns = 8): SpurSpec => ({
    name, agent: "opencode", effort: "medium", max_rounds: 2, slots: 2, deadline_s: 10, mode: "readonly", roots: [],
    stages: [{
      id: "ex", topology: "exchange", max_turns: maxTurns, ...(check ? { check } : {}),
      members: [{ name: "a", brief: "MEMBER_A", initiates: true }, { name: "b", brief: "MEMBER_B" }],
    }],
  })
  const reset = (a: string[], b: string[]) => { seen.a.length = 0; seen.b.length = 0; scripted = { a, b } }
  const material = "TO:a: round-1 material\n```\nE1 raw basket +31.7%\nN2 mom=+20.7%\n```\nStanding note per R1/R4"
  try {
    // the fence rides along, and the initiator's mid-line STOP ends the exchange once the check agrees
    reset(["TO:b: go", "Artifacts confirmed:STOP: 2026 p12 HK done", "TO:b: again", "still talking"], [material, "acknowledged"])
    const honoured = await runSpur(store, spec("ex-hs-ok", "true"), { repo }, { runtimeFactory: () => fakeRt })
    assert.equal(honoured.ok, true, honoured.reason)
    assert.match(seen.a[1], /```[\s\S]*E1 raw basket \+31\.7%[\s\S]*```[\s\S]*Standing note/)
    assert.equal(seen.a.length, 2, "no goodbye loop after the STOP")
    assert.equal(seen.b.length, 1)

    // a red check keeps the exchange open; the spent cap is then graded red and fails with the check's own words
    reset(["TO:b: go", "Artifacts confirmed:STOP: 2026 p12 HK done", "TO:b: again"], [material, "acknowledged"])
    const red = await runSpur(store, spec("ex-hs-red", "echo not converged; false", 4), { repo }, { runtimeFactory: () => fakeRt })
    assert.equal(red.ok, false)
    assert.match(red.reason ?? "", /max_turns[\s\S]*not converged/)

    // only the initiator may close: the peer's mid-line STOP is talk, and a green cap still ends the run
    reset(["TO:b: go", "STOP: done"], ["I never emit STOP: — over to you\nTO:a: your call"])
    const peerOnly = await runSpur(store, spec("ex-hs-peer", "true"), { repo }, { runtimeFactory: () => fakeRt })
    assert.equal(peerOnly.ok, true, peerOnly.reason)
    assert.equal(seen.a.length, 2)
    reset(["TO:b: go", "TO:b: again"], ["TO:a: y", "TO:a: z"])
    const greenCap = await runSpur(store, spec("ex-hs-cap", "true", 3), { repo }, { runtimeFactory: () => fakeRt })
    assert.equal(greenCap.ok, true, greenCap.reason)

    // without a check there is nothing to grade with: the cap fails closed as before
    reset(["TO:b: go", "TO:b: again"], ["TO:a: y", "TO:a: z"])
    const blind = await runSpur(store, spec("ex-hs-blind", undefined, 3), { repo }, { runtimeFactory: () => fakeRt })
    assert.equal(blind.ok, false)
    assert.match(blind.reason ?? "", /max_turns.*no stage check/)
  } finally {
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})
