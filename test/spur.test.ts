import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { summarizeRunHealth } from "../src/dispatcher.ts"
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

// Behaves like acpRuntime at the event boundary — one `init` carrying its own pid per start, a session
// update per prompt, a session id per worker — so the Blackboard sees what a real swarm writes.
function boardRuntime(script: { replies?: Record<string, string[]>; fail?: string } = {}) {
  const pids: Record<string, number> = {}
  let n = 4000
  const runtime: AgentRuntime = {
    async start(o) {
      pids[o.brief] = ++n
      o.onEvent?.("init", { loadSession: true, pid: pids[o.brief] })
      return {
        sessionId: `ses-${o.brief}`,
        sessionMode: "new",
        async prompt(text) {
          o.onEvent?.("session_update", { kind: "tool_call", title: `read ${text}` })
          if (o.brief === script.fail) throw new Error("provider 502")
          return { text: script.replies?.[o.brief]?.shift() ?? `done ${o.brief}`, stopReason: "end_turn" }
        },
        async stop() {},
      }
    },
  }
  return { runtime, pids }
}

const UNITS = { ...SOLO, slots: 2, stages: [{ id: "build", topology: "parallel" as const, units: [{ id: "api", brief: "api" }, { id: "ui", brief: "ui" }] }] }

test("a parallel spur gives each worker its own runs row — own session, pid and mirrored events — settled done", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-spur-units-"))
  const store = openStore(":memory:")
  try {
    const { runtime, pids } = boardRuntime()
    const res = await runSpur(store, { ...UNITS, name: "units" }, { repo, team: "swarm" }, { runtimeFactory: () => runtime })
    assert.equal(res.ok, true, res.reason)

    const rows = store.listRuns()
    const children = rows.filter((r) => r.kind === "spur-unit")
    assert.equal(rows.length, 3, "one parent row plus one child row per worker")
    assert.equal(rows.find((r) => r.id === res.runId)?.kind, "spur")
    assert.match(res.jobId, /^\d{8}-\d{6}-units$/, "a spur mints one timestamped job id from its name")
    assert.ok(rows.every((r) => r.job_id === res.jobId), "the parent and every spur-unit child share one job_id, so acp-board groups them")
    assert.ok(rows.every((r) => r.job_type === "custom"), "and one job_type")
    assert.deepEqual(children.map((c) => `${c.id} | ${c.team} | ${c.agent} | ${c.cwd} | ${c.session_id} | ${c.status}`).sort(), [
      `${res.runId}-build-api | swarm:build:api | custom | ${repo} | ses-api | done`,
      `${res.runId}-build-ui | swarm:build:ui | custom | ${repo} | ses-ui | done`,
    ])
    assert.ok(children.every((c) => c.summary), "a settled child carries a summary")

    for (const c of children) {
      const unit = c.id.slice(`${res.runId}-build-`.length)
      const [init, model, update, ...rest] = store.listEvents(c.id)
      assert.equal(rest.length, 0, "a child mirrors its own worker's events only — no sibling pid to overwrite it")
      assert.equal(init.kind, "init")
      assert.equal((init.payload as { pid: number }).pid, pids[unit])
      assert.equal(model.kind, "model")
      assert.equal((model.payload as { model: string; sessionId: string }).model, "big/one")
      assert.equal((model.payload as { sessionId: string }).sessionId, `ses-${unit}`)
      assert.equal(update.kind, "session_update")
      assert.equal((update.payload as { kind: string }).kind, "tool_call")
      assert.equal(summarizeRunHealth(store, c.id)?.pid, pids[unit], "team_abort reads this worker's own pid")
    }

    const tagged = store.listEvents(res.runId)
      .filter((e) => ["init", "model", "session_update"].includes(e.kind))
      .map((e) => `${e.kind}:${(e.payload as { unitId: string }).unitId}`)
      .sort()
    assert.deepEqual(tagged, ["init:api", "init:ui", "model:api", "model:ui", "session_update:api", "session_update:ui"], "the parent still carries every worker's events, tagged")
  } finally {
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})

test("a failing unit settles its own child runs row failed with the error; its passing sibling settles done", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-spur-units-fail-"))
  const store = openStore(":memory:")
  try {
    const { runtime } = boardRuntime({ fail: "ui" })
    const res = await runSpur(store, { ...UNITS, name: "units" }, { repo }, { runtimeFactory: () => runtime })
    assert.equal(res.ok, false)
    assert.equal(store.getRun(res.runId)?.status, "failed", "the parent row still fails with the stage")
    assert.equal(store.listRuns().length, 3, "a failed unit leaves exactly its own child row")

    const failed = store.getRun(`${res.runId}-build-ui`)
    assert.equal(failed?.status, "failed")
    assert.match(failed?.summary ?? "", /provider 502/)
    assert.equal(store.getRun(`${res.runId}-build-api`)?.status, "done")
  } finally {
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})

test("exchange members settle with their stage: done on a normal exit, failed with the stage error otherwise", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-spur-units-ex-"))
  const store = openStore(":memory:")
  const exchange = (name: string, maxTurns: number): SpurSpec => ({
    ...SOLO, name,
    stages: [{ id: "ex", topology: "exchange", max_turns: maxTurns, members: [{ name: "a", brief: "MEMBER_A", initiates: true }, { name: "b", brief: "MEMBER_B" }] }],
  })
  const unitRows = (runId: string) => store.listRuns().filter((r) => r.kind === "spur-unit" && r.id.startsWith(`${runId}-`)).sort((a, b) => a.id.localeCompare(b.id))
  try {
    const agreed = boardRuntime({ replies: { MEMBER_A: ["TO:b: go", "STOP: agreed"], MEMBER_B: ["acknowledged"] } })
    const ok = await runSpur(store, exchange("ex-ok", 8), { repo }, { runtimeFactory: () => agreed.runtime })
    assert.equal(ok.ok, true, ok.reason)
    assert.deepEqual(unitRows(ok.runId).map((r) => `${r.id} | ${r.team} | ${r.session_id} | ${r.status}`), [
      `${ok.runId}-ex-a | ex-ok:ex:a | ses-MEMBER_A | done`,
      `${ok.runId}-ex-b | ex-ok:ex:b | ses-MEMBER_B | done`,
    ])

    // nobody's prompt dies here: the stage itself runs out of turns, so every member settles failed with the stage's own words
    const stalled = boardRuntime({ replies: { MEMBER_A: ["TO:b: go"], MEMBER_B: ["acknowledged"] } })
    const failed = await runSpur(store, exchange("ex-stall", 1), { repo }, { runtimeFactory: () => stalled.runtime })
    assert.equal(failed.ok, false)
    assert.deepEqual(unitRows(failed.runId).map((r) => `${r.id} | ${r.team} | ${r.status}`), [
      `${failed.runId}-ex-a | ex-stall:ex:a | failed`,
      `${failed.runId}-ex-b | ex-stall:ex:b | failed`,
    ])
    for (const m of ["a", "b"]) assert.match(store.getRun(`${failed.runId}-ex-${m}`)?.summary ?? "", /reached max_turns \(1\) without STOP/)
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

test("spur DAG validates depends_on strictly in TOML and inline spec before starting any worker", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-dag-val-"))
  const store = openStore(":memory:")
  let starts = 0
  const countingRt: AgentRuntime = {
    async start() { starts++; return { sessionId: "s", sessionMode: "new", async prompt() { return { text: "ok", stopReason: "end_turn" } }, async stop() {} } },
  }
  const baseSpec = (stages: SpurSpec["stages"]): SpurSpec => ({
    name: "bad-dag", agent: "opencode", effort: "medium", max_rounds: 1, slots: 3, deadline_s: 10, mode: "readonly", roots: [], stages,
  })
  try {
    assert.throws(() => parseSpurToml(`[spur]\nname = "dup"\n[[stage]]\nid = "a"\ntopology = "gate"\nrun = "true"\n[[stage]]\nid = "a"\ntopology = "gate"\nrun = "true"\n`), /duplicate stage id "a"/)
    assert.throws(() => parseSpurToml(`[spur]\nname = "unk"\n[[stage]]\nid = "b"\ndepends_on = ["missing"]\ntopology = "gate"\nrun = "true"\n`), /unknown stage "missing"/)
    assert.throws(() => parseSpurToml(`[spur]\nname = "cyc"\n[[stage]]\nid = "a"\ndepends_on = ["b"]\ntopology = "gate"\nrun = "true"\n[[stage]]\nid = "b"\ndepends_on = ["a"]\ntopology = "gate"\nrun = "true"\n`), /dependency cycle/)
    assert.throws(() => parseSpurToml(`[spur]\nname = "badtype"\n[[stage]]\nid = "a"\ndepends_on = [""]\ntopology = "gate"\nrun = "true"\n`), /array of non-empty strings/)

    await assert.rejects(() => runSpur(store, baseSpec([{ id: "self", depends_on: ["self"], topology: "solo", brief: "x" }]), { repo }, { runtimeFactory: () => countingRt }), /dependency cycle/)
    await assert.rejects(() => runSpur(store, baseSpec([
      { id: "a", depends_on: ["c"], topology: "solo", brief: "a" },
      { id: "b", depends_on: ["a"], topology: "solo", brief: "b" },
      { id: "c", depends_on: ["b"], topology: "solo", brief: "c" },
    ]), { repo }, { runtimeFactory: () => countingRt }), /dependency cycle/)
    assert.equal(starts, 0, "invalid DAG must fail before starting any worker")
  } finally {
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})

test("spur DAG schedules Gantt dependencies immediately, forwards upstream outputs to briefs/Blackboard, and keeps legacy spurs quiet", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-dag-gantt-"))
  const store = openStore(":memory:")
  const times: Record<string, { start: number; end: number }> = {}
  const seenBriefs: Record<string, string> = {}
  const delays: Record<string, number> = { "0a": 120, "0b": 120, "0c": 550, "3": 900, "1": 80, "2": 80 }
  const longPayload = `LABELED_SET_SHA=abc123 ${"X".repeat(2200)} TAIL_MARKER`
  const timedRt: AgentRuntime = {
    async start(opts) {
      const id = Object.keys(delays).find((k) => opts.brief.includes(`TASK:${k}`)) ?? "unknown"
      return {
        sessionId: `s-${id}`,
        sessionMode: "new",
        async prompt(text: string) {
          seenBriefs[id] = text
          const start = Date.now()
          await new Promise((r) => setTimeout(r, delays[id] ?? 20))
          const end = Date.now()
          times[id] = { start, end }
          return { text: id === "0a" ? longPayload : `DONE:${id}`, stopReason: "end_turn" }
        },
        async stop() {},
      }
    },
  }
  try {
    const toml = `
[spur]
name = "gantt-prep"
agent = "opencode"
slots = 3
deadline_s = 30

[[stage]]
id = "0a"
topology = "solo"
brief = "TASK:0a build labeled set"

[[stage]]
id = "0c"
topology = "solo"
brief = "TASK:0c scoring script"

[[stage]]
id = "3"
topology = "solo"
brief = "TASK:3 input mix"

[[stage]]
id = "0b"
depends_on = ["0a"]
topology = "solo"
brief = "TASK:0b split slices"

[[stage]]
id = "lock"
depends_on = ["0a", "0b", "0c"]
topology = "gate"
run = "printf 'LOCKED:%s' \\"$WHL_UPSTREAM_IDS\\""

[[stage]]
id = "1"
depends_on = ["lock"]
topology = "solo"
brief = "TASK:1 baseline"

[[stage]]
id = "2"
depends_on = ["lock"]
topology = "solo"
brief = "TASK:2 recall@10"
`
    const parsed = parseSpurToml(toml, "gantt.toml")
    const res = await runSpur(store, parsed, { repo }, { runtimeFactory: () => timedRt })
    assert.equal(res.ok, true, res.reason)
    assert.equal(res.outputs.lock, "LOCKED:0a,0b,0c")

    // 0b starts right after 0a while 0c and 3 are still running
    assert.ok(times["0b"].start >= times["0a"].end, "0b must hold until 0a finishes")
    assert.ok(times["0b"].start < times["0c"].end, `expected 0b to start before 0c ended (${times["0b"].start} < ${times["0c"].end})`)

    // lock ran after 0a, 0b, 0c finished; 1 and 2 ran after lock and started before slow 3 finished
    const lockMaxDep = Math.max(times["0a"].end, times["0b"].end, times["0c"].end)
    assert.ok(times["1"].start >= lockMaxDep, "stage 1 must wait for lock (0a, 0b, 0c)")
    assert.ok(times["2"].start >= lockMaxDep, "stage 2 must wait for lock (0a, 0b, 0c)")
    assert.ok(times["1"].start < times["3"].end, "stage 1 should not be blocked by unrelated task 3")

    // Upstream brief injection (bounded to 2000 chars + Blackboard hint) + full text in Blackboard
    assert.match(seenBriefs["0b"], /## Upstream Results \(Blackboard\)/)
    assert.match(seenBriefs["0b"], /### 0a \(topic: spur:gantt-prep:0a\)/)
    assert.match(seenBriefs["0b"], /LABELED_SET_SHA=abc123/)
    assert.match(seenBriefs["0b"], /knowledge_search\("spur:gantt-prep:0a"\)/)
    assert.doesNotMatch(seenBriefs["0b"], /TAIL_MARKER/, "brief excerpt should cap at 2000 chars")
    assert.equal(store.searchKnowledge("TAIL_MARKER", { repo: resolve(repo) }).length, 0, "spur DAG stage notes are job-scoped and do not pollute outside jobs")
    const hits = store.searchKnowledge("TAIL_MARKER", { repo: resolve(repo), job_id: res.jobId })
    assert.equal(hits.length, 1, "Blackboard stores full upstream output beyond 2000-char brief cap")
    assert.equal(hits[0].topic, "spur:gantt-prep:0a")
    assert.equal(hits[0].scope, "job")

    // Legacy sequential spur does NOT publish stage notes to Blackboard (protects pr_review INV-11)
    const legacyStore = openStore(":memory:")
    try {
      const legacy = await runSpur(legacyStore, {
        name: "legacy-seq", agent: "opencode", effort: "medium", max_rounds: 1, slots: 2, deadline_s: 10, mode: "readonly", roots: [],
        stages: [{ id: "g", topology: "gate", run: "echo seq-only" }],
      }, { repo })
      assert.equal(legacy.ok, true)
      assert.equal(legacyStore.searchKnowledge("seq-only", { repo: resolve(repo) }).length, 0)
    } finally {
      legacyStore.close()
    }
  } finally {
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})

test("spur DAG stops scheduling new stages on failure and drains in-flight workers cleanly (INV-1)", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-dag-fail-"))
  const store = openStore(":memory:")
  const started: string[] = []
  let slowEndedAt = 0
  const rt: AgentRuntime = {
    async start(opts) {
      const id = opts.brief.split(":")[1]
      return {
        sessionId: `s-${id}`,
        sessionMode: "new",
        async prompt() {
          started.push(id)
          if (id === "0a") {
            await new Promise((r) => setTimeout(r, 80))
            throw new Error("0a boom")
          }
          await new Promise((r) => setTimeout(r, 350))
          slowEndedAt = Date.now()
          return { text: `ok-${id}`, stopReason: "end_turn" }
        },
        async stop() {},
      }
    },
  }
  try {
    const res = await runSpur(store, {
      name: "dag-fail", agent: "opencode", effort: "medium", max_rounds: 1, slots: 3, deadline_s: 10, mode: "readonly", roots: [],
      stages: [
        { id: "0a", topology: "solo", brief: "TASK:0a" },
        { id: "0c", topology: "solo", brief: "TASK:0c" },
        { id: "0b", depends_on: ["0a"], topology: "solo", brief: "TASK:0b" },
        { id: "lock", depends_on: ["0a", "0b", "0c"], topology: "gate", run: "echo should-not-run" },
      ],
    }, { repo }, { runtimeFactory: () => rt })
    const returnedAt = Date.now()
    assert.equal(res.ok, false)
    assert.match(res.reason ?? "", /0a boom/)
    assert.deepEqual([...new Set(started)].sort(), ["0a", "0c"], "dependent stages 0b/lock must never start after 0a fails")
    assert.ok(slowEndedAt > 0 && slowEndedAt <= returnedAt, "INV-1: in-flight stage 0c must finish before runSpur returns")
  } finally {
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})

test("a [spur].type is typed by the fixed vocabulary, and a spur may not be named by a generic slug (pr-review only for a review run)", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-spur-job-"))
  const store = openStore(":memory:")
  let starts = 0
  const rt: AgentRuntime = {
    async start() { starts++; return { sessionId: "s", sessionMode: "new", async prompt() { return { text: "ok", stopReason: "end_turn" } }, async stop() {} } },
  }
  const toml = (type: string) => `[spur]\nname = "gantt-prep"\nagent = "opencode"\ntype = "${type}"\n[[stage]]\nid = "g"\ntopology = "gate"\nrun = "true"\n`
  try {
    assert.equal(parseSpurToml(toml("gantt")).type, "gantt")
    assert.throws(() => parseSpurToml(toml("history")), /\[spur\]\.type: unknown job_type "history"/)
    assert.throws(() => parseSpurToml(toml("swarm")), /\[spur\]\.type: unknown job_type "swarm"/)

    const staged = await runSpur(store, parseSpurToml(toml("gantt")), { repo }, { runtimeFactory: () => rt })
    assert.equal(staged.ok, true, staged.reason)
    assert.match(staged.jobId, /^\d{8}-\d{6}-gantt-prep$/)
    assert.equal(store.getRun(staged.runId)?.job_id, staged.jobId)
    assert.equal(store.getRun(staged.runId)?.job_type, "gantt", "the TOML's type reaches the run row (INV-2)")

    // A review run may wear the pr-review card's name as its slug and type; no other spur may.
    const review = await runSpur(store, { ...solo(), name: "pr-review" }, { repo, runKind: "review" }, { runtimeFactory: () => rt })
    assert.equal(review.ok, true, review.reason)
    assert.match(review.jobId, /^\d{8}-\d{6}-pr-review$/)
    assert.equal(store.getRun(review.runId)?.job_type, "pr-review")

    // An inline spec (spur_run's `spec`) meets the same validator: the TOML parser is not the only door.
    const inline = await runSpur(store, { ...solo(), name: "typed-inline", type: "gantt" }, { repo }, { runtimeFactory: () => rt })
    assert.equal(store.getRun(inline.runId)?.job_type, "gantt")
    await assert.rejects(
      runSpur(store, { ...solo(), name: "typed-bad", type: "history" } as unknown as SpurSpec, { repo }, { runtimeFactory: () => rt }),
      /\[spur\]\.type: unknown job_type "history"/,
    )

    const before = { runs: store.listRuns().length, starts }
    for (const name of ["worker", "research", "test", "pr-review"]) {
      await assert.rejects(runSpur(store, { ...solo(), name }, { repo }, { runtimeFactory: () => rt }), new RegExp(`name "${name}" is reserved`))
    }
    assert.deepEqual({ runs: store.listRuns().length, starts }, before, "a refused name creates no run row and starts no worker")
  } finally {
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})

test("spur supports heterogeneous per-unit and per-stage agents and fails closed on missing ladders (INV-10)", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-spur-het-"))
  const store = openStore(":memory:")
  const prevModels = process.env.WHL_MODELS
  const modelsPath = join(repo, "models.toml")
  writeFileSync(modelsPath, [
    `[agents.opencode]`,
    `thinking = ["glm-5.4"]`,
    `simple = ["glm-5.3-flash"]`,
    `[agents."opencode:minimax"]`,
    `thinking = ["MiniMax-M4"]`,
    `simple = ["MiniMax-M3.1-Flash"]`,
    `[agents.agy]`,
    `thinking = ["gemini-4-neon-high"]`,
    `simple = ["gemini-4-neon-low"]`,
    `[agents.grok]`,
    `thinking = ["grok-4.7"]`,
    `simple = ["grok-4.7"]`,
  ].join("\n"))
  process.env.WHL_MODELS = modelsPath
  const seen: Array<{ agent: string; model?: string; factoryAgent: string }> = []
  const deps = {
    runtimeFactory: (ropts: { agent: string }) => ({
      async start(opts: { agent: string; model?: string }) {
        seen.push({ agent: opts.agent, model: opts.model, factoryAgent: ropts.agent })
        return {
          sessionId: `s-${opts.agent}-${seen.length}`,
          sessionMode: "new" as const,
          async prompt() { return { text: `from:${opts.agent}:${opts.model}`, stopReason: "end_turn" } },
          async stop() {},
        }
      },
    }),
  }
  try {
    const spec = parseSpurToml([
      `[spur]`,
      `name = "council-het"`,
      `agent = "opencode"`,
      `slots = 4`,
      `[[stage]]`,
      `id = "proposals"`,
      `topology = "parallel"`,
      `units = [`,
      `  { id = "glm", brief = "GLM" },`,
      `  { id = "minimax", agent = "opencode:minimax", brief = "MM" },`,
      `  { id = "neon", agent = "agy", brief = "NEON" },`,
      `  { id = "grok", agent = "grok", brief = "GROK" },`,
      `]`,
      `[[stage]]`,
      `id = "review"`,
      `topology = "solo"`,
      `agent = "grok"`,
      `depends_on = ["proposals"]`,
      `brief = "REVIEW"`,
    ].join("\n"))
    const res = await runSpur(store, spec, { repo }, deps)
    assert.equal(res.ok, true, res.reason)
    assert.deepEqual(res.modelsUsed.sort(), ["MiniMax-M4", "gemini-4-neon-high", "glm-5.4", "grok-4.7"])
    assert.equal(store.getRun(`${res.runId}-proposals-minimax`)?.agent, "opencode:minimax")
    assert.equal(store.getRun(`${res.runId}-proposals-neon`)?.agent, "agy")
    assert.equal(store.getRun(`${res.runId}-proposals-grok`)?.agent, "grok")
    assert.equal(store.getRun(`${res.runId}-review`)?.agent, "grok")
    assert.ok(seen.every((s) => s.agent === s.factoryAgent), "runtimeFactory receives each unit's own agent")

    // Missing ladder for a later unit fails closed before starting any stage (INV-10).
    const beforeStarts = seen.length
    const missing = await runSpur(store, {
      ...spec,
      name: "council-missing",
      stages: [{ id: "proposals", topology: "parallel", units: [{ id: "a", brief: "ok" }, { id: "b", agent: "claude", brief: "no ladder" }] }],
    }, { repo }, deps)
    assert.equal(missing.ok, false)
    assert.match(missing.reason ?? "", /no \[agents\.claude\] table/)
    assert.equal(seen.length, beforeStarts, "no worker may start when any unit's ladder is missing")
  } finally {
    if (prevModels === undefined) delete process.env.WHL_MODELS
    else process.env.WHL_MODELS = prevModels
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})

// Relative clock (receipt 2026-12-31, council diff-display-rule: seats at 74 s and 50 s, a third at
// 838 s with zero output). Seats on one brief should cost alike: T = median landing time of the
// landed majority; at inspect × T the runner's trail is recorded, at abort × T it is stopped and
// rides on as a partial, not a failure. The fake's stop() ends the pending prompt the way the real
// runtime does (child exit → reject) — and a cut seat must not walk to a fallback rung.
function clockRuntime(fastMs: number, lateMs: number, rejections: string[]) {
  const pending = new Map<string, () => void>()
  const runtime: AgentRuntime = {
    async start(o) {
      const slow = /\bslow\b/.test(o.brief)
      const late = /\blate\b/.test(o.brief)
      o.onEvent?.("init", { pid: slow ? 7 : 8 })
      return {
        sessionId: `ses-${slow ? "slow" : late ? "late" : "fast"}`, sessionMode: "new",
        async prompt(text) {
          o.onEvent?.("session_update", { kind: "tool_call", title: `read ${slow ? "check_skill_shape.py" : text.slice(0, 8)}` })
          o.onEvent?.("session_update", { kind: "agent_thought_chunk", preview: slow ? "the file is exactly 120 lines" : "quick" })
          if (slow) return new Promise<never>((_, reject) => pending.set(o.brief, () => { rejections.push("rejected"); reject(new Error("ACP agent exited (SIGTERM)")) }))
          await new Promise((r) => setTimeout(r, late ? lateMs : fastMs))
          return { text: `done ${slow ? "slow" : late ? "late" : "fast"}`, stopReason: "end_turn" }
        },
        async stop() { const r = pending.get(o.brief); pending.delete(o.brief); r?.() },
      }
    },
  }
  return runtime
}
const seats = (...units: string[]) => ({ ...SOLO, name: "clock", slots: 3, relative_deadline: { inspect: 3, abort: 6 }, stages: [{ id: "seats", topology: "parallel" as const, units: units.map((u) => ({ id: u, brief: u })) }] })

test("relative clock: two fast seats set T; a seat still running at abort × T is cut and rides on as a partial, not a failure", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-spur-clock-"))
  const store = openStore(":memory:")
  try {
    const rejections: string[] = []
    const t0 = Date.now()
    const res = await runSpur(store, seats("a", "b", "slow"), { repo }, { runtimeFactory: () => clockRuntime(100, 0, rejections) })
    assert.equal(res.ok, true, res.reason)
    assert.ok(Date.now() - t0 < 3000, `the cut lands at 6 × T, not at the ${SOLO.deadline_s} s ceiling (${Date.now() - t0} ms)`)
    const stage = res.stages[0]
    assert.deepEqual(Object.keys(stage.outputs), ["a", "b"], "the landed proposals flow on")
    assert.equal(stage.cut?.length, 1)
    assert.match(stage.cut![0], /cut at [6-9]\.\d × T \(T = \d+ ms\) — last: read check_skill_shape\.py \| the file is exactly 120 lines/)
    assert.deepEqual(rejections, ["rejected"], "the cut seat's prompt is rejected once — the ladder never walks to a fallback rung")
    assert.equal(res.stages[0].inspected, undefined, "a cut seat is reported as cut, not as inspected")
    const cutRow = store.getRun(`${res.runId}-seats-slow`)
    assert.equal(cutRow?.status, "failed", "the cut seat's own row says it did not finish")
    assert.match(cutRow?.summary ?? "", /^cut at .* × T/, "and names the clock, not a provider error")
    const kinds = store.listEvents(res.runId).map((e) => e.kind)
    assert.ok(kinds.includes("relative_inspect") && kinds.indexOf("relative_inspect") < kinds.indexOf("relative_abort"), "inspect is recorded before the cut")
  } finally {
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})

test("relative clock: a seat that lands between inspect and abort keeps its proposal and carries its trail", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-spur-clock-late-"))
  const store = openStore(":memory:")
  try {
    const res = await runSpur(store, seats("a", "b", "late"), { repo }, { runtimeFactory: () => clockRuntime(100, 450, []) })
    assert.equal(res.ok, true, res.reason)
    assert.deepEqual(Object.keys(res.stages[0].outputs), ["a", "b", "late"], "a late lander is a proposal, not a cut")
    assert.equal(res.stages[0].cut, undefined)
    assert.equal(res.stages[0].inspected?.length, 1, "its trail at inspect × T is kept for the critic")
    assert.match(res.stages[0].inspected![0], /\[late\] landed; inspected at [3-5]\.\d × T — last: read late/)
  } finally {
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})

test("relative clock: inert under three seats and off without the key — a failing unit still fails the stage", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-spur-clock-off-"))
  const store = openStore(":memory:")
  try {
    const two = await runSpur(store, { ...UNITS, name: "clock2", relative_deadline: { inspect: 3, abort: 6 } }, { repo }, { runtimeFactory: () => boardRuntime({ fail: "ui" }).runtime })
    assert.equal(two.ok, false, "two seats cannot form a majority: the key is inert and the failure stands")
    const { relative_deadline: _ignored, ...bare } = seats("api", "ui", "extra")
    const three = await runSpur(store, { ...bare, name: "clock3" }, { repo }, { runtimeFactory: () => boardRuntime({ fail: "ui" }).runtime })
    assert.equal(three.ok, false, "without the key nothing changes")
    const keyed = await runSpur(store, { ...seats("api", "ui", "extra"), name: "clock4" }, { repo }, { runtimeFactory: () => boardRuntime({ fail: "ui" }).runtime })
    assert.equal(keyed.ok, false, "a real failure is never masked as a cut")
    assert.equal(keyed.stages[0].cut, undefined)
  } finally {
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})

test("relative_deadline parses as inspect/abort and refuses an abort that does not exceed inspect", () => {
  const toml = (v: string) => `[spur]\nname = "rd"\nrelative_deadline = "${v}"\n[[stage]]\nid = "s"\ntopology = "solo"\nbrief = "hi"\n`
  assert.deepEqual(parseSpurToml(toml("3/6")).relative_deadline, { inspect: 3, abort: 6 })
  assert.throws(() => parseSpurToml(toml("6/3")), /1 <= inspect < abort/)
  assert.throws(() => parseSpurToml(toml("soon")), /must be "inspect\/abort"/)
})
