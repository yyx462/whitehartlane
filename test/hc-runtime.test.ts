import assert from "node:assert/strict"
import test from "node:test"
import { createRuntime, hcRuntime } from "../src/runtime.ts"

test("createRuntime selects hcRuntime when show or keep is set", () => {
  assert.equal(createRuntime({ agent: "opencode", show: true }), hcRuntime)
  assert.equal(createRuntime({ agent: "opencode", keep: true }), hcRuntime)
})

test("hcRuntime leaves child terminal open on stop when keep is true", async () => {
  const calls: string[][] = []

  const sess = await hcRuntime.start({
    agent: "opencode",
    cwd: "/tmp/demo",
    mode: "readonly",
    allowedRoots: [],
    brief: "keep open test",
    show: true,
    keep: true,
    hcRunner: (args) => {
      calls.push(args)
      if (args[0] === "run") return JSON.stringify({ id: "t9k" })
      if (args[0] === "read") return "PONG\n"
      return ""
    },
  })

  await sess.prompt("Ping")
  await sess.stop()

  assert.equal(
    calls.some((c) => c[0] === "kill"),
    false,
  )
})

test("hcRuntime waits for readiness, sends with --wait, reads screen, and kills on stop", async () => {
  const calls: string[][] = []
  const events: Array<{ kind: string; payload: unknown }> = []

  const sess = await hcRuntime.start({
    agent: "opencode",
    cwd: "/tmp/demo",
    mode: "readonly",
    allowedRoots: [],
    brief: "pong test",
    show: true,
    deadlineMs: 90_000,
    onEvent: (kind, payload) => events.push({ kind, payload }),
    hcRunner: (args) => {
      calls.push(args)
      if (args[0] === "run") return JSON.stringify({ id: "t9z" })
      if (args[0] === "read") return "PONG\n"
      return ""
    },
  })

  assert.equal(sess.sessionId, "t9z")
  assert.equal(sess.sessionMode, "new")

  const res = await sess.prompt("Ping! Reply with PONG.")
  assert.equal(res.stopReason, "end_turn")
  assert.equal(res.text, "PONG")
  assert.deepEqual(events, [{ kind: "hc_turn", payload: { tid: "t9z" } }])

  await sess.stop()

  assert.deepEqual(calls, [
    ["run", "--bg", "--json", "--cwd", "/tmp/demo", "--", "opencode"],
    ["wait", "t9z", "--timeout", "60"],
    ["send", "--wait", "--timeout", "90", "t9z", "Ping! Reply with PONG."],
    ["read", "--lines", "100", "t9z"],
    ["kill", "t9z"],
  ])
})

test("hcRuntime kills spawned terminal if startup readiness wait fails", async () => {
  const calls: string[][] = []

  await assert.rejects(
    () =>
      hcRuntime.start({
        agent: "opencode",
        cwd: "/tmp/demo",
        mode: "readonly",
        allowedRoots: [],
        brief: "boot failure",
        show: true,
        hcRunner: (args) => {
          calls.push(args)
          if (args[0] === "run") return JSON.stringify({ id: "t9e" })
          if (args[0] === "wait") throw new Error("wait timed out")
          return ""
        },
      }),
    /wait timed out/,
  )

  assert.deepEqual(calls, [
    ["run", "--bg", "--json", "--cwd", "/tmp/demo", "--", "opencode"],
    ["wait", "t9e", "--timeout", "60"],
    ["kill", "t9e"],
  ])
})
