import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { acpRuntime, type LiveSession } from "../src/runtime.ts"

const fakeAgentPath = resolve(dirname(fileURLToPath(import.meta.url)), "fake-acp-agent.mjs")

test("acp prompt deadline is a silence budget: a streaming agent outlives it, a silent one is cut, a never-silent one hits the cap", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "whl-acp-watchdog-"))
  const start = (deadlineMs: number) => acpRuntime.start({ agent: "custom", command: ["node", fakeAgentPath], cwd, mode: "readonly", allowedRoots: [], brief: "watchdog test", deadlineMs })
  let sess: LiveSession | undefined
  try {
    // [TEST_STREAM:<total_ms>:<gap_ms>] is a working agent: a thought chunk every gap_ms for total_ms, then the answer.
    sess = await start(400)
    const res = await sess.prompt("[TEST_STREAM:1000:50] review")
    assert.equal(res.stopReason, "end_turn")
    assert.equal(res.text, "streamed")
    await sess.stop()

    sess = await start(400)
    await assert.rejects(sess.prompt("[TEST_STALL] review"), /ACP prompt timed out after 400ms of silence/)
    await sess.stop()

    sess = await start(200)
    const t0 = Date.now()
    await assert.rejects(sess.prompt("[TEST_STREAM:10000:25] review"), /ACP prompt timed out at the 800ms hard cap/)
    assert.ok(Date.now() - t0 < 3000, "the cap bounded the turn")
  } finally {
    await sess?.stop().catch(() => {})
    rmSync(cwd, { recursive: true, force: true })
  }
})

test("acpRuntime handles initialize, permission gating, streaming, loadSession, and clean stop", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "whl-acp-"))
  const events: Array<{ kind: string; payload: unknown }> = []
  let sess: LiveSession | undefined
  let resumed: LiveSession | undefined
  try {
    sess = await acpRuntime.start({
      agent: "custom",
      command: ["node", fakeAgentPath],
      cwd,
      mode: "readonly",
      allowedRoots: [],
      brief: "permission test",
      onEvent: (kind, payload) => events.push({ kind, payload }),
    })

    const res1 = await sess.prompt("[TEST_PERMS] check permissions")
    assert.equal(res1.stopReason, "end_turn")
    assert.equal(res1.text, "perms:allow_once,reject_once;turns:1")
    assert.ok(events.some((e) => e.kind === "permission"))
    const firstId = sess.sessionId
    await sess.stop()

    resumed = await acpRuntime.start({
      agent: "custom",
      command: ["node", fakeAgentPath],
      cwd,
      mode: "readonly",
      allowedRoots: [],
      brief: "resume test",
      resumeSessionId: firstId,
    })
    assert.equal(resumed.sessionId, firstId)
    const res2 = await resumed.prompt("second turn")
    assert.equal(res2.text, "echo:second turn;turns:2")
    await resumed.stop()
  } finally {
    await sess?.stop().catch(() => {})
    await resumed?.stop().catch(() => {})
    rmSync(cwd, { recursive: true, force: true })
  }
})

test("a model the agent rejects is a start failure, and an agent that cannot set a model never starts a session", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "whl-acp-model-"))
  const base = { agent: "custom", cwd, mode: "readonly" as const, allowedRoots: [], brief: "model test" }
  let ok: LiveSession | undefined
  try {
    await assert.rejects(
      acpRuntime.start({ ...base, command: ["node", fakeAgentPath], model: "bad/model" }),
      /ACP start failed for custom: Invalid params: model not found: bad\/model/,
    )
    await assert.rejects(
      acpRuntime.start({ ...base, command: ["node", fakeAgentPath, "--no-model-support"], model: "big/one" }),
      /cannot set model "big\/one": this agent has neither session\/set_config_option nor session\/set_model/,
    )
    ok = await acpRuntime.start({ ...base, command: ["node", fakeAgentPath], model: "big/two" })
    assert.equal((await ok.prompt("hi")).text, "echo:hi;turns:1")
  } finally {
    await ok?.stop().catch(() => {})
    rmSync(cwd, { recursive: true, force: true })
  }
})

test("a turn that did not end normally is not an answer (r-c0f1b622): stopReason cancelled rejects instead of returning text", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "whl-acp-cancelled-"))
  let sess: LiveSession | undefined
  try {
    sess = await acpRuntime.start({ agent: "custom", command: ["node", fakeAgentPath], cwd, mode: "readonly", allowedRoots: [], brief: "cancelled test" })
    await assert.rejects(sess.prompt("[TEST_CANCELLED] review"), /ACP prompt ended with stopReason "cancelled"/)
  } finally {
    await sess?.stop().catch(() => {})
    rmSync(cwd, { recursive: true, force: true })
  }
})
