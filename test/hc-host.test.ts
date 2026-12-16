import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { buildHcAgentArgv, HcHost, hcTerminalName, parseHcStatus, parseHcTerminalId } from "../src/adapters/hc-host.ts"
import { Rail } from "../src/adapters/rail.ts"
import { DEFAULT_SPAWN_MODEL, parseSpawnArgs } from "../src/doors/spawn.ts"

function tmpDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

test("hcTerminalName and parsers handle hc JSON output cleanly", () => {
  assert.equal(hcTerminalName("W-Task.1!"), "w-task-1")
  assert.equal(parseHcStatus('{"state":"live","status":{"app":"pi","state":"working"}}'), "working")
  assert.equal(parseHcStatus('{"state":"live","status":{"app":"pi","state":"blocked"}}'), "blocked")
  assert.equal(parseHcStatus('{"state":"live","status":{"app":"pi","state":"idle"}}'), "idle")
  assert.equal(parseHcStatus('{"state":"live","status":null}'), "idle")
  assert.equal(parseHcStatus('{"state":"finished","status":null}'), "idle")
  assert.equal(parseHcStatus('{"status":"done"}'), "idle")
  assert.equal(parseHcStatus("not json"), "unknown")
  assert.equal(parseHcTerminalId('{"address":"t37","name":"whl-probe"}', "fallback"), "t37")
  assert.equal(parseHcTerminalId('{"id":"t9z"}', "fallback"), "t9z")
  assert.equal(parseHcTerminalId("plain", "fallback"), "fallback")
})

test("buildHcAgentArgv handles codex, agy, grok flags and refuses unsupported temperature pins", () => {
  const dir = tmpDir("whl-hc-argv-")
  try {
    const codex = buildHcAgentArgv({ kind: "codex", briefPath: join(dir, "b.md"), cwd: dir, model: "openai/gpt-5", hold: true })
    assert.equal(codex.ok, true)
    assert.deepEqual(codex.argv, ["codex", "--no-daemon", "--model", "gpt-5"])

    const agy = buildHcAgentArgv({ kind: "agy", briefPath: join(dir, "b.md"), cwd: dir, resumeSession: "conv-1", hold: true })
    assert.equal(agy.ok, true)
    assert.deepEqual(agy.argv, ["agy", "--conversation", "conv-1"])

    const grok = buildHcAgentArgv({ kind: "grok", briefPath: join(dir, "b.md"), cwd: dir, model: "xai/grok-4", resumeSession: "ses-2", hold: true })
    assert.equal(grok.ok, true)
    assert.deepEqual(grok.argv, ["grok", "--model", "grok-4", "--resume", "ses-2"])

    const badTemp = buildHcAgentArgv({ kind: "pi", briefPath: join(dir, "b.md"), cwd: dir, temperature: 0.4, hold: true })
    assert.equal(badTemp.ok, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("HcHost spawns under master parent, places pane on left in Herdr.app, renames it, and returns focus", () => {
  const dir = tmpDir("whl-hc-host-")
  try {
    const brief = join(dir, "brief.md")
    writeFileSync(brief, "Say PONG")
    const hcCalls: string[][] = []
    const appCalls: string[][] = []
    const host = new HcHost({
      masterTerminal: "t2q",
      show: "left",
      jobId: "j-abc123",
      hcRun: (args) => {
        hcCalls.push(args)
        if (args[0] === "run") return { status: 0, stdout: '{"address":"t9x","state":"live"}' }
        if (args[0] === "get") return { status: 0, stdout: '{"state":"live","status":{"app":"pi","state":"working"}}' }
        return { status: 0, stdout: "" }
      },
      appRun: (args) => {
        appCalls.push(args)
        return { status: 0, stdout: "" }
      },
    })

    const ok = host.inhabit("w-audit", "w-audit", { kind: "pi", briefPath: brief, cwd: dir, hold: false })
    assert.equal(ok, true)

    // hc run carried --parent t2q, labels, and pi
    const runCall = hcCalls.find((c) => c[0] === "run")!
    assert.ok(runCall.includes("--parent") && runCall.includes("t2q"))
    assert.ok(runCall.includes("whl_role=worker"))
    assert.ok(runCall.includes("whl_agent=pi"))
    assert.ok(runCall.includes("whl_job=j-abc123"))

    // herdr-app placed on left, renamed with worker prefix, returned focus to t2q
    assert.deepEqual(appCalls, [
      ["do", "pane.focus", "--terminal", "t2q"],
      ["do", "terminal.keep", "--terminal", "t9x", "--place", "right"],
      ["do", "pane.swap", "--direction", "left"],
      ["do", "pane.rename", "--name", "↳ [pi] audit"],
      ["do", "pane.focus", "--terminal", "t2q"],
    ])

    // brief sent via hc send after hc wait
    assert.ok(hcCalls.some((c) => c[0] === "wait" && c[1] === "t9x"))
    assert.ok(hcCalls.some((c) => c[0] === "send" && c[1] === "t9x" && c[2] === "Say PONG"))

    // status + alive + retire
    assert.equal(host.status("w-audit"), "working")
    assert.equal(host.alive("w-audit"), true)
    host.retire("w-audit")
    assert.ok(hcCalls.some((c) => c[0] === "kill" && c[1] === "t9x"))
    assert.ok(hcCalls.some((c) => c[0] === "rm" && c[1] === "t9x"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("HcHost with show=sidebar leaves worker nested in sidebar without opening a pane", () => {
  const dir = tmpDir("whl-hc-sidebar-")
  try {
    const brief = join(dir, "brief.md")
    writeFileSync(brief, "hi")
    const appCalls: string[][] = []
    const host = new HcHost({
      masterTerminal: "t2q",
      show: "sidebar",
      hcRun: (args) => ({ status: 0, stdout: args[0] === "run" ? '{"id":"t8y"}' : "" }),
      appRun: (args) => {
        appCalls.push(args)
        return { status: 0, stdout: "" }
      },
    })
    assert.equal(host.inhabit("w-bg", "w-bg", { kind: "opencode", briefPath: brief, cwd: dir, hold: true }), true)
    assert.equal(appCalls.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("parseSpawnArgs validates --show, --runtime, and agent-scoped default model", () => {
  const dir = tmpDir("whl-spawn-show-")
  try {
    const okPi = parseSpawnArgs(["--agent", "pi", "--task", "hi", "--cwd", dir, "--show", "left", "--runtime", "hc", "--wait"])
    assert.equal(okPi.ok, true)
    assert.equal(okPi.value.show, "left")
    assert.equal(okPi.value.runtime, "hc")
    assert.equal(okPi.value.model, DEFAULT_SPAWN_MODEL)

    const okOc = parseSpawnArgs(["--agent", "opencode", "--task", "hi", "--cwd", dir, "--wait"])
    assert.equal(okOc.ok, true)
    assert.equal(okOc.value.model, DEFAULT_SPAWN_MODEL)

    // agy, codex, grok keep their native default models unless --model is passed
    for (const agent of ["agy", "codex", "grok", "claude"]) {
      const r = parseSpawnArgs(["--agent", agent, "--task", "hi", "--cwd", dir, "--wait"])
      assert.equal(r.ok, true)
      assert.equal(r.value.model, undefined, `${agent} must not default to glm-5.3-flash`)
    }

    const badShow = parseSpawnArgs(["--agent", "pi", "--task", "hi", "--cwd", dir, "--show", "top", "--wait"])
    assert.equal(badShow.ok, false)
    assert.match(badShow.why, /--show/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("HcHost accepts folder-trust dialog with enter and cleans up leaked terminal on send failure", () => {
  const dir = tmpDir("whl-hc-banner-")
  try {
    const brief = join(dir, "brief.md")
    writeFileSync(brief, "Write PONG")

    // Case 1: folder trust prompt -> sends enter -> sends brief cleanly
    const calls1: string[][] = []
    const host1 = new HcHost({
      show: "sidebar",
      hcRun: (args) => {
        calls1.push(args)
        if (args[0] === "run") return { status: 0, stdout: '{"address":"t7a"}' }
        if (args[0] === "get") {
          return { status: 0, stdout: '{"state":"live","status":{"app":"antigravity","kind":"permission","msg":"Trust this folder?","state":"blocked"}}' }
        }
        return { status: 0, stdout: "" }
      },
      appRun: () => ({ status: 0, stdout: "" }),
    })
    assert.equal(host1.inhabit("w-agy", "w-agy", { kind: "agy", briefPath: brief, cwd: dir, hold: false }), true)
    assert.ok(calls1.some((c) => c[0] === "keys" && c[1] === "t7a" && c[2] === "enter"))
    assert.ok(calls1.some((c) => c[0] === "send" && c[1] === "t7a" && c[2] === "Write PONG"))

    // Case 2: send fails persistently -> cleans up terminal with kill + rm so retry never hits name_taken
    const calls2: string[][] = []
    const host2 = new HcHost({
      show: "sidebar",
      hcRun: (args) => {
        calls2.push(args)
        if (args[0] === "run") return { status: 0, stdout: '{"address":"t7b"}' }
        if (args[0] === "send") return { status: 1, stdout: "" }
        return { status: 0, stdout: "" }
      },
      appRun: () => ({ status: 0, stdout: "" }),
    })
    assert.equal(host2.inhabit("w-fail", "w-fail", { kind: "agy", briefPath: brief, cwd: dir, hold: false }), false)
    assert.ok(calls2.some((c) => c[0] === "kill" && c[1] === "t7b"))
    assert.ok(calls2.some((c) => c[0] === "rm" && c[1] === "t7b"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("Rail tickPrivilege answers hc permission dialogs via JEV judge (allow + deny + queued note flush)", () => {
  const dir = tmpDir("whl-hc-perm-")
  try {
    const unitDir = join(dir, "units", "task")
    mkdirSync(unitDir, { recursive: true })
    const brief = join(dir, "brief.md")
    writeFileSync(brief, "Check theme colors in ~/.config/herdr-app/themes")

    let blocked = true
    let screen = "Permission required\nAccess external directory /Users/tester/.config/herdr-app/themes\nAllow once"
    let sendShouldFail = false
    const hcCalls: string[][] = []
    const host = new HcHost({
      show: "sidebar",
      hcRun: (args) => {
        hcCalls.push(args)
        if (args[0] === "run") return { status: 0, stdout: '{"address":"t3r","state":"live"}' }
        if (args[0] === "get") {
          return {
            status: 0,
            stdout: blocked
              ? '{"state":"live","status":{"app":"opencode","kind":"permission","msg":"permission","state":"blocked"}}'
              : '{"state":"live","status":null}',
          }
        }
        if (args[0] === "read") return { status: 0, stdout: screen }
        if (args[0] === "keys") {
          blocked = false
          screen = "working..."
          return { status: 0, stdout: "" }
        }
        if (args[0] === "send") {
          return { status: sendShouldFail ? 1 : 0, stdout: "" }
        }
        return { status: 0, stdout: "" }
      },
      appRun: () => ({ status: 0, stdout: "" }),
    })

    const judgeCalls: { path: string; context?: string }[] = []
    const logs: string[] = []
    const rail = new Rail({
      argvDir: dir,
      home: "/Users/tester",
      host,
      ledger: null,
      log: (m) => logs.push(m),
      judge: (input) => {
        judgeCalls.push({ path: input.path, context: input.context })
        return input.path.includes("herdr-app/themes") ? 0.95 : 0.05
      },
    })

    // 1. Allow path: JEV returns 0.95 -> grants root in opencode.json + presses enter via hc keys
    assert.equal(rail.spawnWorker("w-task", "opencode", brief, unitDir), true)
    assert.equal(host.terminalIdOf(rail.scopedName("w-task")), "t3r")

    const sweep1 = rail.tickPrivilege()
    assert.ok(sweep1.answered.has("w-task"), "tickPrivilege must answer blocked hc worker")
    assert.equal(sweep1.capped.size, 0)
    assert.equal(judgeCalls.length, 1)
    assert.equal(judgeCalls[0]!.path, "/Users/tester/.config/herdr-app/themes")
    assert.ok(hcCalls.some((c) => c[0] === "keys" && c[1] === "t3r" && c[2] === "enter"))
    const cfg = JSON.parse(readFileSync(join(unitDir, "opencode.json"), "utf8")) as {
      permission?: { external_directory?: Record<string, string> }
    }
    assert.equal(cfg.permission?.external_directory?.["/Users/tester/.config/herdr-app/**"], "allow")

    // 2. Deny path: JEV returns 0.05 -> presses esc + queues note when hc send fails -> flushes when idle
    blocked = true
    screen = "Permission required\nAccess external directory /Users/tester/unrelated/notes.txt"
    sendShouldFail = true
    const sweep2 = rail.tickPrivilege()
    assert.ok(sweep2.answered.has("w-task"))
    assert.ok(hcCalls.some((c) => c[0] === "keys" && c[1] === "t3r" && c[2] === "esc"))
    assert.equal(rail.hasPendingNote("w-task"), true)

    sendShouldFail = false
    const flushed = rail.flushPendingNotes()
    assert.equal(flushed, 1)
    assert.equal(rail.hasPendingNote("w-task"), false)
    assert.ok(hcCalls.some((c) => c[0] === "send" && c[1] === "t3r" && c[2]?.startsWith("[permission]")))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
