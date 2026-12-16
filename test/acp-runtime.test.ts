import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { acpRuntime, type LiveSession } from "../src/runtime.ts"

const fakeAgentPath = resolve(dirname(fileURLToPath(import.meta.url)), "fake-acp-agent.mjs")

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
