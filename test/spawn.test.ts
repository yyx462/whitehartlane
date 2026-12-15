import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { OpenCodeHost } from "../src/adapters/opencode-host.ts"
import { createJob, openSession, saveJob, wakeFirstMate } from "../src/adapters/store.ts"
import { loadManifest, WORKER_KINDS } from "../src/doors/hooks.ts"
import { prepareRun } from "../src/doors/run.ts"
import { materializeTaskProgram, parseDurationSeconds, parseSpawnArgs, waitForJob } from "../src/doors/spawn.ts"
import type { CmdResult, Transport } from "../src/ports/transport.ts"

function tmpDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function fakeTransport(calls: string[][]): Transport {
  const ok = (): CmdResult => ({ status: 0, stdout: "{}", stderr: "" })
  return {
    exec(...args: string[]) {
      calls.push(args)
      return ok()
    },
    splitPane: () => "p1",
    closePane: () => {},
    renamePane: () => {},
    layoutOf: () => null,
    tabCreate: () => ({ root: "p1", tab: "t1", status: 0 }),
    closeTab: () => {},
  }
}

test("parseDurationSeconds parses s/m/h and refuses invalid values", () => {
  assert.equal(parseDurationSeconds("30"), 30)
  assert.equal(parseDurationSeconds("45s"), 45)
  assert.equal(parseDurationSeconds("15m"), 900)
  assert.equal(parseDurationSeconds("2h"), 7200)
  assert.equal(parseDurationSeconds("0"), null)
  assert.equal(parseDurationSeconds("-5m"), null)
  assert.equal(parseDurationSeconds("abc"), null)
})

test("parseSpawnArgs validates required flags, @file tasks, and wake consumers", () => {
  const dir = tmpDir("whl-spawn-args-")
  try {
    const promptFile = join(dir, "prompt.md")
    writeFileSync(promptFile, "Audit the auth middleware.\n")

    // Missing wake consumer is refused
    const noWake = parseSpawnArgs(["--agent", "opencode", "--task", "do work", "--cwd", dir])
    assert.equal(noWake.ok, false)
    assert.match(noWake.why, /--wait/)

    // Unsupported agent is refused
    const badAgent = parseSpawnArgs(["--agent", "unknown-bot", "--task", "do work", "--cwd", dir, "--wait"])
    assert.equal(badAgent.ok, false)
    assert.match(badAgent.why, /unsupported --agent/)

    // Path traversal deliverable is refused
    const badDeliv = parseSpawnArgs(["--agent", "opencode", "--task", "do work", "--cwd", dir, "--deliverable", "../escape.md", "--wait"])
    assert.equal(badDeliv.ok, false)
    assert.match(badDeliv.why, /--deliverable/)

    // Valid @file task + --wait + --timeout + --model + --root
    const good = parseSpawnArgs(
      [
        "--agent", "claude",
        "--task", `@${promptFile}`,
        "--cwd", dir,
        "--model", "anthropic/claude-sonnet-4-5",
        "--timeout", "10m",
        "--deliverable", "audit.md",
        "--root", dir,
        "--wait",
        "--json",
      ],
      { cwd: dir },
    )
    assert.equal(good.ok, true)
    assert.equal(good.value.agent, "claude")
    assert.equal(good.value.task, "Audit the auth middleware.")
    assert.equal(good.value.model, "anthropic/claude-sonnet-4-5")
    assert.equal(good.value.deadlineS, 600)
    assert.equal(good.value.deliverable, "audit.md")
    assert.equal(good.value.wait, true)
    assert.equal(good.value.json, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("loadManifest admits every supported worker_kind and OpenCodeHost forwards flags honestly", () => {
  const dir = tmpDir("whl-kinds-")
  try {
    for (const kind of WORKER_KINDS) {
      const p = join(dir, kind)
      mkdirSync(p, { recursive: true })
      writeFileSync(
        join(p, "workflow.toml"),
        [
          "[workflow]",
          `name = "k-${kind}"`,
          `worker_kind = "${kind}"`,
          "[[stage]]",
          'id = "s1"',
          'topology = "solo"',
          'brief = "hello"',
        ].join("\n"),
      )
      const m = loadManifest(p)
      assert.equal(m.workflow.worker_kind, kind)
    }

    // OpenCodeHost: claude forwards --model (stripped) and --resume, refuses temperature
    const brief = join(dir, "brief.md")
    writeFileSync(brief, "do the thing")
    const calls: string[][] = []
    const host = new OpenCodeHost(fakeTransport(calls))
    const prevJitter = process.env.AGENTIC_OS_BIRTH_JITTER_MS
    process.env.AGENTIC_OS_BIRTH_JITTER_MS = "0"
    try {
      const okClaude = host.inhabit("w-1", "p1", {
        kind: "claude",
        briefPath: brief,
        cwd: dir,
        model: "anthropic/claude-sonnet-4-5",
        resumeSession: "ses_123",
        hold: true,
      })
      assert.equal(okClaude, true)
      const startCall = calls.find((c) => c[0] === "agent" && c[1] === "start")
      assert.ok(startCall)
      assert.ok(startCall.includes("--kind") && startCall.includes("claude"))
      assert.ok(startCall.includes("--model") && startCall.includes("claude-sonnet-4-5"))
      assert.ok(startCall.includes("--resume") && startCall.includes("ses_123"))

      // Temperature pin on claude refuses honestly (INV-2)
      const refused = host.inhabit("w-2", "p2", {
        kind: "claude",
        briefPath: brief,
        cwd: dir,
        temperature: 0.3,
        hold: true,
      })
      assert.equal(refused, false)
    } finally {
      if (prevJitter === undefined) delete process.env.AGENTIC_OS_BIRTH_JITTER_MS
      else process.env.AGENTIC_OS_BIRTH_JITTER_MS = prevJitter
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("materializeTaskProgram produces a valid WhiteHartLane program and concurrent spawns do not collide", () => {
  const home = tmpDir("whl-home-")
  const workspace = tmpDir("whl-ws-")
  const prevHome = process.env.AGENTIC_OS_HOME
  process.env.AGENTIC_OS_HOME = home
  try {
    const a = materializeTaskProgram(
      { agent: "opencode", task: "Inspect API", cwd: workspace, name: "inspect-api" },
      { rootDir: join(home, "spawns") },
    )
    const b = materializeTaskProgram(
      { agent: "claude", task: "Inspect DB", cwd: workspace, name: "inspect-db" },
      { rootDir: join(home, "spawns") },
    )
    assert.notEqual(a.dir, b.dir)
    const rA = prepareRun(a.dir)
    const rB = prepareRun(b.dir)
    assert.equal(rA.ok, true, rA.ok ? "" : rA.why)
    assert.equal(rB.ok, true, rB.ok ? "" : rB.why)
    assert.notEqual(rA.job.id, rB.job.id)
  } finally {
    if (prevHome === undefined) delete process.env.AGENTIC_OS_HOME
    else process.env.AGENTIC_OS_HOME = prevHome
    rmSync(home, { recursive: true, force: true })
    rmSync(workspace, { recursive: true, force: true })
  }
})

test("wakeFirstMate treats tool=wait as a process spawner and waitForJob resolves on wake.json", async () => {
  const home = tmpDir("whl-wait-home-")
  const prevHome = process.env.AGENTIC_OS_HOME
  process.env.AGENTIC_OS_HOME = home
  try {
    const session = openSession({ kind: "standalone", key: join(home, "prog") })
    const job = createJob({ sid: session.id, stoodUpBy: "standalone", workflow: "fan-out", task: "demo", runDir: true })
    job.spawner = { tool: "wait", session_id: "pid-99999", since: new Date().toISOString() }
    saveJob(job)

    const unitDir = join(job.dir, "units", "task")
    mkdirSync(unitDir, { recursive: true })
    writeFileSync(join(unitDir, "result.md"), "all done\n")

    let promptCalled = false
    let doorbellCalled = false
    setTimeout(() => {
      wakeFirstMate(job, "done", join(job.dir, "report.json"), {
        promptPane: () => {
          promptCalled = true
          return true
        },
        doorbell: () => {
          doorbellCalled = true
          return true
        },
      })
    }, 30)

    const res = await waitForJob(job, { pollMs: 20, timeoutMs: 2_000 })
    assert.equal(res.ok, true)
    assert.equal(res.outcome, "done")
    assert.equal(res.deliverablePath, join(unitDir, "result.md"))
    assert.equal(promptCalled, false, "wait spawner must not prompt a herdr pane")
    assert.equal(doorbellCalled, false, "wait spawner must not ring the human doorbell")
    assert.equal(existsSync(join(job.dir, "wake.json")), true)
  } finally {
    if (prevHome === undefined) delete process.env.AGENTIC_OS_HOME
    else process.env.AGENTIC_OS_HOME = prevHome
    rmSync(home, { recursive: true, force: true })
  }
})

test("e2e: whl spawn --agent mock --wait --json runs through the real orchestrator and returns deliverable", () => {
  const home = tmpDir("whl-e2e-home-")
  const workspace = tmpDir("whl-e2e-ws-")
  try {
    const bin = join(import.meta.dirname, "..", "bin", "whitehartlane")
    const realOrchestrator = join(import.meta.dirname, "..", "bin", "orchestrator")
    const r = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        bin,
        "spawn",
        "--agent",
        "mock",
        "--task",
        "Say hello in result.md",
        "--cwd",
        workspace,
        "--wait",
        "--json",
      ],
      {
        encoding: "utf8",
        timeout: 20_000,
        env: {
          ...process.env,
          AGENTIC_OS_HOME: home,
          AGENTIC_OS_DRIVER: "0",
          AGENTIC_OS_ORCHESTRATOR: realOrchestrator,
          AGENTIC_OS_NOTIFY: "0",
        },
      },
    )
    assert.equal(r.status, 0, `expected rc=0, got ${r.status}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`)
    const out = JSON.parse(r.stdout.trim()) as {
      ok: boolean
      outcome: string
      job: string
      agent: string
      deliverable: string | null
      wake: { outcome?: string } | null
    }
    assert.equal(out.ok, true)
    assert.equal(out.outcome, "done")
    assert.equal(out.agent, "mock")
    assert.ok(out.deliverable && existsSync(out.deliverable), `deliverable missing: ${out.deliverable}`)
    assert.match(readFileSync(out.deliverable, "utf8"), /DRY-RUN/)
    assert.equal(out.wake?.outcome, "done")
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(workspace, { recursive: true, force: true })
  }
})
