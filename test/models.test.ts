import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { asLevel, defaultLevel, ladderWorker, loadModels, modelRefusal, parseModelsToml, refuseDirectModels } from "../src/models.ts"
import type { AgentRuntime } from "../src/runtime.ts"

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const fixture = join(rootDir, "test", "fixtures", "models.toml")
process.env.WHL_MODELS = fixture

const LADDER = { thinking: ["big/one", "big/two", "big/three"], simple: ["cheap/flash"] }
const OPTS = { agent: "custom", cwd: "/tmp", mode: "readonly" as const, allowedRoots: [], brief: "You are the worker." }

function fakeRuntime(onPrompt: (model: string, n: number, text: string) => string) {
  const calls: Array<{ model: string; n: number; text: string; onStart?: boolean }> = []
  const runtime: AgentRuntime = {
    async start(opts) {
      if (opts.model === "big/three") throw new Error("provider 429")
      let n = 0
      return {
        sessionId: `ses-${opts.model}`,
        sessionMode: "new" as const,
        async prompt(text: string) {
          n++
          calls.push({ model: opts.model!, n, text })
          return { text: onPrompt(opts.model!, n, text), stopReason: "end_turn" }
        },
        async stop() { calls.push({ model: opts.model!, n, text: "", onStart: true }) },
      }
    },
  }
  return { runtime, calls }
}

test("models.toml is typed strictly: unknown sections and keys are refused, both levels are required", () => {
  assert.deepEqual(Object.keys(loadModels()).sort(), ["custom", "opencode"])
  assert.throws(() => parseModelsToml(`[agents.opencode]\nthinking = ["a/b"]\n`), /simple must be a non-empty array/)
  assert.throws(() => parseModelsToml(`[agents.opencode]\nthinking = ["a/b"]\nsimple = []\n`), /simple must be a non-empty array/)
  assert.throws(() => parseModelsToml(`[agents.opencode]\nthinking = ["a/b"]\nsimple = ["x"]\nmodel = "a/b"\n`), /has no "model" level — a level is thinking \| simple/)
  assert.throws(() => parseModelsToml(`[agents.opencode]\nthinking = "a/b"\nsimple = ["x"]\n`), /thinking must be a non-empty array/)
  assert.throws(() => parseModelsToml(`[ladder]\norder = ["a/b"]\n`), /unknown section "ladder"/)
  assert.throws(() => parseModelsToml(`# a comment is not a ladder\n`), /no \[agents\.<name>\] table/)
  assert.throws(() => loadModels("/nonexistent/models.toml"), /not found — whl refuses to pick a model on its own/)
})

test("a direct model id is refused everywhere with one message; levels validate and default from effort", () => {
  const refusal = /refuses direct model ids.*thinking \| simple/
  assert.throws(() => refuseDirectModels({ model: "zhipuai-coding-plan/glm-5.3" }, "spur.toml"), refusal)
  assert.throws(() => refuseDirectModels({ stages: [{ units: [{ model: "x" }] }] }, "spec"), /spec\.stages\.0\.units\.0\.model/)
  assert.throws(() => refuseDirectModels({ fallback_models: ["x"] }, "pr_review"), /pr_review\.fallback_models/)
  assert.doesNotThrow(() => refuseDirectModels({ level: "simple", stages: [{ units: [{ level: "thinking" }] }] }))
  assert.throws(() => asLevel("zhipuai-coding-plan/glm-5.3", "--level"), refusal)
  assert.match(modelRefusal("--model"), /^--model: whl refuses direct model ids/)
  assert.equal(asLevel("simple", "x"), "simple")
  assert.equal(asLevel(undefined, "x"), undefined)
  assert.deepEqual((["low", "medium", "high"] as const).map(defaultLevel), ["simple", "thinking", "thinking"])
})

test("ladder: a start failure and a prompt failure each move to the next rung; a restarted session is re-primed with its brief", async () => {
  const events: Array<[string, unknown]> = []
  const { runtime, calls } = fakeRuntime((model, n) => {
    if (model !== "big/one") return "GOOD"
    if (n === 2) throw new Error("ACP prompt timed out after 360000ms of silence")
    return "BAD"
  })
  const worker = ladderWorker(runtime, { ...OPTS, onEvent: (k, p) => { events.push([k, p]) } }, LADDER.thinking, "thinking")

  const first = await worker.prompt(OPTS.brief)
  assert.equal(first.text, "BAD")
  const revised = await worker.prompt("Stage check failed. Fix and resend.")
  assert.equal(revised.text, "GOOD")
  assert.equal(worker.sessionId, "ses-big/two")
  await worker.stop()

  assert.deepEqual(calls.map((c) => `${c.model}:${c.n}${c.onStart ? ":stop" : ""}`), ["big/one:1", "big/one:2", "big/one:2:stop", "big/two:1", "big/two:1:stop"])
  assert.ok(calls[3].text.startsWith(`${OPTS.brief}\n\n-----\nStage check failed.`), "the restarted session must meet its brief again")
  assert.deepEqual(worker.used, ["big/one", "big/two"])
  assert.deepEqual(events.filter(([k]) => k === "model").map(([, p]) => (p as { model: string }).model), ["big/one", "big/two"])
  assert.deepEqual(events.filter(([k]) => k === "model_fallback").map(([, p]) => (p as { model: string }).model), ["big/one"])
  assert.equal((events.find(([k]) => k === "model")?.[1] as { sessionId: string }).sessionId, "ses-big/one")
})

test("ladder: exhaustion names every rung and the last error; an empty answer is a result, not a failure", async () => {
  const { runtime } = fakeRuntime(() => { throw new Error("provider 529") })
  const worker = ladderWorker(runtime, OPTS, ["big/one", "big/two", "big/three"], "thinking")
  await assert.rejects(worker.prompt(OPTS.brief), /all 3 thinking models failed for custom \(big\/one > big\/two > big\/three\): provider 429 — see: whl models/)

  const quiet = fakeRuntime(() => "")
  const ok = ladderWorker(quiet.runtime, OPTS, LADDER.simple, "simple")
  assert.equal((await ok.prompt(OPTS.brief)).text, "")
  assert.deepEqual(ok.used, ["cheap/flash"])
})

test("CLI: `whl models` prints the ladders, `--model` is refused before anything runs, a missing file says how to create it", () => {
  const whl = join(rootDir, "bin", "whl.ts")
  const env = { ...process.env, WHL_HOME: mkdtempSync(join(tmpdir(), "whl-cli-")) } as Record<string, string>
  const run = (args: string[], models = fixture) =>
    spawnSync(process.execPath, ["--experimental-strip-types", whl, ...args], { encoding: "utf8", env: { ...env, WHL_MODELS: models } })

  const shown = run(["models"])
  assert.equal(shown.status, 0, shown.stderr)
  assert.deepEqual(JSON.parse(shown.stdout), {
    custom: { thinking: ["big/one", "big/two"], simple: ["cheap/flash", "cheap/two"] },
    opencode: { thinking: ["zhipuai-coding-plan/glm-5.4", "opencode-go/glm-5.4"], simple: ["zhipuai-coding-plan/glm-5.3-flash", "opencode-go/glm-5.3-flash"] },
  })

  const refused = run(["spur", "whatever.toml", "--model", "zhipuai-coding-plan/glm-5.3"])
  assert.equal(refused.status, 2)
  assert.match(refused.stderr, /--model: whl refuses direct model ids/)
  assert.equal(refused.stdout, "")

  const missing = run(["models"], join(env.WHL_HOME, "none.toml"))
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /not found — whl refuses to pick a model on its own[\s\S]*\[agents\.opencode\]/)

  const help = spawnSync(process.execPath, ["--experimental-strip-types", whl, "--help"], { encoding: "utf8", env })
  assert.match(help.stdout, /whl models +Print the model ladders/)
  assert.match(help.stdout, /--model, model =, fallback_models = are refused/)
  assert.doesNotMatch(help.stdout, /--model <m>/)
  rmSync(env.WHL_HOME, { recursive: true, force: true })
})
