// driver-process — the REAL driver process (bin/driver), started the way
// the door starts it, against a scripted node that is the only thing on
// PATH. What the loop tests prove with a hand-turned tick, this proves
// about the process: it claims its home, it stays alive, it is the only
// one, and it lets go.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { ChildProcess } from "node:child_process"
import { installFakeNode } from "./fake-node.ts"

const HOME = mkdtempSync(join(tmpdir(), "whl-driver-process-"))
process.env.AGENTIC_OS_HOME = HOME
const ROOT = join(import.meta.dirname, "..", "..")
const DOOR = join(ROOT, "bin", "driver")
const { attachPane, createJob, loadJob, openSession, pidAlive, readEvents } = await import("../../src/adapters/store.ts")
const { enqueueNodeWork, nodeWorkRoot, readNodeWorkResult } = await import("../../src/adapters/node-work.ts")
const { driverLeasePath, ensureDriver, liveDriver, readDriverLease } = await import("../../src/adapters/driver-lease.ts")
const { closeThroughDriver, driverDoor, lookThroughDriver } = await import("../../src/driver/client.ts")

const NODE = installFakeNode("whl-driver-bin-")

// no node on PATH but the fake: if anything in the driver reached for a
// spelled command, it would fail here, loudly
const ENV = (): NodeJS.ProcessEnv => ({
  AGENTIC_OS_HOME: HOME,
  AGENTIC_OS_NOTIFY: "0",
  PATH: NODE.bin,
  FAKE_NODE_CALLS: NODE.calls,
  FAKE_NODE_STATE: NODE.state,
})

async function until(what: string, ok: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}

async function stopDriver(): Promise<void> {
  const lease = readDriverLease()
  if (lease && pidAlive(lease.pid)) {
    try {
      process.kill(lease.pid, "SIGTERM")
    } catch {
      /* already gone */
    }
    await until("the driver to let go of its home", () => liveDriver() === null)
  }
}

test.beforeEach(() => {
  NODE.reset()
  return stopDriver()
})
test.after(async () => {
  await stopDriver()
  rmSync(HOME, { recursive: true, force: true })
  rmSync(NODE.bin, { recursive: true, force: true })
})

function jobWith(label: string, pane: string) {
  const session = openSession({ cwd: HOME })
  const job = createJob({ sid: session.id, stoodUpBy: "standalone", workflow: "fan-out", task: "driver process test", runDir: true })
  attachPane(job, { label, pane })
  return job
}

test("the door asks, a driver is started, the pane is closed and booked — and the driver stays alive", async () => {
  const job = jobWith("w-a", "wK:p1")
  NODE.set([{ name: "w-a", pane_id: "wK:p1" }], ["wK:p1"])
  assert.equal(liveDriver(), null, "premise: no driver is running")

  const report = await closeThroughDriver({ sid: job.sid, jid: job.id }, [{ label: "w-a", pane: "wK:p1" }], {
    door: driverDoor(join(ROOT, "bin")),
    env: ENV(),
  })

  assert.equal(report.why, "the driver answered")
  assert.deepEqual(report.survivors, [])
  assert.deepEqual(report.result?.panes.map((p) => p.state), ["gone"])
  const after = loadJob(job.sid, job.id)!
  assert.ok(after.panes[0]!.died, "the death is on the job record")
  assert.equal(readEvents(job.sid).find((e) => e.kind === "pane.died")?.actor, "driver")

  const first = liveDriver()
  assert.ok(first, "the driver stays alive after it answered")
  const beat = readDriverLease()!.renewed
  await new Promise((r) => setTimeout(r, 2_600))
  assert.equal(liveDriver()?.pid, first.pid, "still the same driver")
  assert.notEqual(readDriverLease()!.renewed, beat, "its claim keeps beating")
  assert.match(readFileSync(join(HOME, "driver.log"), "utf8"), /driver up — pid \d+, home .*, node herdr \(built-in default\)/)
})

test("a pane the node will not close is reported alive and stays on the record", async () => {
  const job = jobWith("w-b", "wK:p2")
  NODE.set([{ name: "w-b", pane_id: "wK:p2" }], ["wK:p2"], ["wK:p2"])
  const report = await closeThroughDriver({ sid: job.sid, jid: job.id }, [{ label: "w-b", pane: "wK:p2" }], {
    door: driverDoor(join(ROOT, "bin")),
    env: ENV(),
  })
  assert.deepEqual(report.survivors, [{ label: "w-b", pane: "wK:p2" }])
  assert.equal(report.result?.panes[0]!.state, "alive")
  assert.equal(loadJob(job.sid, job.id)!.panes[0]!.died, undefined)
})

test("a second driver on a live home exits at once and leaves the first alone", async () => {
  NODE.set([], [])
  const first = ensureDriver(DOOR, ENV())
  assert.equal(first.ok, true)
  await until("the first driver to claim the home", () => liveDriver() !== null)
  const holder = liveDriver()!.pid

  const second: ChildProcess = spawn(process.execPath, ["--experimental-strip-types", DOOR], { env: ENV(), stdio: "ignore" })
  const code = await new Promise<number | null>((resolve) => second.on("exit", resolve))
  assert.equal(code, 0)
  assert.equal(liveDriver()?.pid, holder)
  assert.ok(pidAlive(holder))
})

test("SIGTERM lets go of the home; a deleted home stops the driver by itself", async () => {
  NODE.set([], [])
  assert.equal(ensureDriver(DOOR, ENV()).ok, true)
  await until("the driver to claim the home", () => liveDriver() !== null)
  const pid = liveDriver()!.pid

  process.kill(pid, "SIGTERM")
  await until("the claim to be released", () => liveDriver() === null)
  assert.equal(existsSync(driverLeasePath()), false)
  assert.match(readFileSync(join(HOME, "driver.log"), "utf8"), /driver down — SIGTERM/)

  // the orphan rule: a driver whose home was deleted serves nothing
  const ghostHome = mkdtempSync(join(tmpdir(), "whl-driver-ghost-"))
  const ghost: ChildProcess = spawn(process.execPath, ["--experimental-strip-types", DOOR], { env: { ...ENV(), AGENTIC_OS_HOME: ghostHome }, stdio: "ignore" })
  try {
    await until("the ghost driver to claim its home", () => existsSync(join(ghostHome, "driver.json")))
    rmSync(ghostHome, { recursive: true, force: true })
    const code = await new Promise<number | null>((resolve) => ghost.on("exit", resolve))
    assert.equal(code, 0, "it stopped by itself")
  } finally {
    ghost.kill("SIGTERM")
    rmSync(ghostHome, { recursive: true, force: true })
  }
})

test("with the driver off, nothing is started, nothing is asked, nothing is confirmed", async () => {
  NODE.set([], [])
  const report = await closeThroughDriver({ sid: "s-x", jid: "j-x" }, [{ label: "w-a", pane: "wK:p1", open: true }], {
    door: driverDoor(join(ROOT, "bin")),
    env: { ...ENV(), AGENTIC_OS_DRIVER: "0" },
  })
  assert.equal(report.result, null)
  assert.match(report.why, /driver is off/)
  assert.deepEqual(report.survivors, [{ label: "w-a", pane: "wK:p1", open: true }])
  assert.equal(liveDriver(), null)
  assert.deepEqual(NODE.callsMade(), [], "the node was never dialled")
})

test("a look through the real driver returns the node's own list and touches nothing", async () => {
  NODE.set([{ name: "w-a", pane_id: "wK:p1" }], ["wK:p1", "wK:p2"])

  const look = await lookThroughDriver({ door: driverDoor(join(ROOT, "bin")), env: ENV() })

  assert.deepEqual(look.node, { agents: [{ name: "w-a", pane: "wK:p1" }], panes: ["wK:p1", "wK:p2"] })
  assert.deepEqual(NODE.callsMade(), ["agent list", "pane list"])
})

test("a request nobody has answered yet is still in the queue — it is not lost, it waits", async () => {
  const work = enqueueNodeWork({ op: "close", by: "test", job: { sid: "s-1", jid: "j-1" }, panes: [{ label: "w-a", pane: "wK:p1" }] })
  await stopDriver()
  assert.equal(liveDriver(), null, "premise: no driver is running")
  assert.ok(existsSync(join(nodeWorkRoot(), `${work.id}.json`)), "no driver, no answer: the request stays")
  assert.equal(readNodeWorkResult(work.id), null)
})
