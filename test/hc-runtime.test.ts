import assert from "node:assert/strict"
import { homedir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { acpRuntime, buildHcArgv, buildOpencodeConfig, createRuntime, hcRuntime, isValidAgent } from "../src/runtime.ts"

function expectedOpencodeArgv(opts: { cwd: string; model?: string; mode: "readonly" | "worktree"; allowedRoots: string[] }): string[] {
  return ["env", `OPENCODE_CONFIG_CONTENT=${JSON.stringify(buildOpencodeConfig(opts))}`, "opencode", "--standalone"]
}

test("createRuntime selects hcRuntime when show or keep is set", () => {
  assert.equal(createRuntime({ agent: "opencode", show: true }), hcRuntime)
  assert.equal(createRuntime({ agent: "opencode", keep: true }), hcRuntime)
  assert.equal(createRuntime({ agent: "grok" }), acpRuntime)
  assert.equal(createRuntime({ agent: "agy" }), acpRuntime)
  assert.equal(createRuntime({ agent: "opencode:minimax" }), acpRuntime)
  assert.equal(createRuntime({ agent: "grok", show: true }), hcRuntime)
  assert.equal(createRuntime({ agent: "pi" }), hcRuntime)
  assert.equal(createRuntime({ agent: "pi:alt" }), hcRuntime)
})

test("isValidAgent accepts harnesses and <harness>:<profile> and rejects invalid names", () => {
  for (const ok of ["opencode", "agy", "grok", "opencode:minimax", "agy:helium", "grok:fast"]) {
    assert.equal(isValidAgent(ok), true, ok)
  }
  for (const bad of ["bogus", "opencode:", "opencode:BAD", "opencode:a:b", ":minimax"]) {
    assert.equal(isValidAgent(bad), false, bad)
  }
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
    ["run", "--bg", "--json", "--cwd", "/tmp/demo", "--", ...expectedOpencodeArgv({ cwd: "/tmp/demo", mode: "readonly", allowedRoots: [] })],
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
    ["run", "--bg", "--json", "--cwd", "/tmp/demo", "--", ...expectedOpencodeArgv({ cwd: "/tmp/demo", mode: "readonly", allowedRoots: [] })],
    ["wait", "t9e", "--timeout", "60"],
    ["kill", "t9e"],
  ])
})

test("opencode hcRuntime wires model and sandboxing via OPENCODE_CONFIG_CONTENT + --standalone", async () => {
  const calls: string[][] = []
  const sess = await hcRuntime.start({
    agent: "opencode",
    cwd: "/tmp/work",
    model: "zhipuai-coding-plan/glm-5.3-flash",
    mode: "readonly",
    allowedRoots: ["~/.vista", "../shared"],
    brief: "sandbox + model test",
    show: true,
    hcRunner: (args) => {
      calls.push(args)
      if (args[0] === "run") return JSON.stringify({ id: "t9m" })
      return ""
    },
  })
  await sess.stop()

  const runCall = calls[0]
  assert.deepEqual(runCall.slice(0, 7), ["run", "--bg", "--json", "--cwd", "/tmp/work", "--", "env"])
  assert.equal(runCall[8], "opencode")
  assert.equal(runCall[9], "--standalone")
  assert.ok(runCall[7].startsWith("OPENCODE_CONFIG_CONTENT="))

  const cfg = JSON.parse(runCall[7].slice("OPENCODE_CONFIG_CONTENT=".length)) as {
    model?: string
    permission?: { edit?: string; external_directory?: Record<string, string> }
  }
  assert.equal(cfg.model, "zhipuai-coding-plan/glm-5.3-flash")
  assert.equal(cfg.permission?.edit, "deny")
  assert.deepEqual(cfg.permission?.external_directory, {
    "*": "deny",
    "/tmp/work/**": "allow",
    [`${join(homedir(), ".vista")}/**`]: "allow",
    "/tmp/shared/**": "allow",
  })
})

test("opencode worktree mode allows edits while still sandboxing external_directory", () => {
  const cfg = buildOpencodeConfig({
    cwd: "/tmp/wt-1",
    model: "minimax-cn-coding-plan/MiniMax-M4",
    mode: "worktree",
    allowedRoots: ["/tmp/extra"],
  }) as { model?: string; permission?: { edit?: string; external_directory?: Record<string, string> } }

  assert.equal(cfg.model, "minimax-cn-coding-plan/MiniMax-M4")
  assert.equal(cfg.permission?.edit, undefined)
  assert.deepEqual(cfg.permission?.external_directory, {
    "*": "deny",
    "/tmp/wt-1/**": "allow",
    "/tmp/extra/**": "allow",
  })
})

test("buildHcArgv formats model flags cleanly across pi, claude, codex, gemini, agy, grok, and custom", () => {
  assert.deepEqual(
    buildHcArgv({ agent: "pi", cwd: "/tmp", model: "anthropic/claude-sonnet-4-6", mode: "readonly", allowedRoots: [] }),
    ["pi", "--provider", "anthropic", "--model", "claude-sonnet-4-6"],
  )
  assert.deepEqual(
    buildHcArgv({ agent: "pi", cwd: "/tmp", model: "openrouter/anthropic/claude-sonnet-4", mode: "readonly", allowedRoots: [] }),
    ["pi", "--provider", "openrouter", "--model", "anthropic/claude-sonnet-4"],
  )
  assert.deepEqual(
    buildHcArgv({ agent: "pi", cwd: "/tmp", model: "claude-sonnet-4-6", mode: "readonly", allowedRoots: [] }),
    ["pi", "--model", "claude-sonnet-4-6"],
  )
  assert.deepEqual(
    buildHcArgv({ agent: "pi", cwd: "/tmp", mode: "readonly", allowedRoots: [] }),
    ["pi"],
  )

  assert.deepEqual(
    buildHcArgv({ agent: "claude", cwd: "/tmp", model: "sonnet", mode: "readonly", allowedRoots: [] }),
    ["claude", "--model", "sonnet"],
  )
  assert.deepEqual(
    buildHcArgv({ agent: "claude", cwd: "/tmp", mode: "readonly", allowedRoots: [] }),
    ["claude"],
  )

  assert.deepEqual(
    buildHcArgv({ agent: "codex", cwd: "/tmp", model: "o4-mini", mode: "readonly", allowedRoots: [] }),
    ["codex", "--model", "o4-mini"],
  )
  assert.deepEqual(
    buildHcArgv({ agent: "codex", cwd: "/tmp", mode: "readonly", allowedRoots: [] }),
    ["codex"],
  )

  assert.deepEqual(
    buildHcArgv({ agent: "gemini", cwd: "/tmp", model: "gemini-2.5-pro", mode: "readonly", allowedRoots: [] }),
    ["gemini", "--model", "gemini-2.5-pro"],
  )
  assert.deepEqual(
    buildHcArgv({ agent: "gemini", cwd: "/tmp", mode: "readonly", allowedRoots: [] }),
    ["gemini"],
  )

  assert.deepEqual(
    buildHcArgv({ agent: "agy", cwd: "/tmp", model: "gemini-4-carbon-high", mode: "readonly", allowedRoots: [] }),
    ["agy", "--model", "gemini-4-carbon-high"],
  )
  assert.deepEqual(
    buildHcArgv({ agent: "grok", cwd: "/tmp", model: "grok-4.7", mode: "readonly", allowedRoots: [] }),
    ["grok", "--model", "grok-4.7"],
  )
  assert.deepEqual(
    buildHcArgv({ agent: "agy:helium", cwd: "/tmp", model: "gemini-helium-high", mode: "readonly", allowedRoots: [] }),
    ["agy", "--model", "gemini-helium-high"],
  )
  const mmArgv = buildHcArgv({ agent: "opencode:minimax", cwd: "/tmp", model: "minimax-cn-coding-plan/MiniMax-M4", mode: "readonly", allowedRoots: [] })
  assert.equal(mmArgv[2], "opencode")
  assert.equal(mmArgv[3], "--standalone")

  assert.deepEqual(
    buildHcArgv({ agent: "custom", cwd: "/tmp", command: ["my-agent", "--fast"], mode: "readonly", allowedRoots: [] }),
    ["my-agent", "--fast"],
  )
})
