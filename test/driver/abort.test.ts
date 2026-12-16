// abort — the real verb (bin/whitehartlane) with a real driver it starts
// itself, against a scripted node that is the only program on PATH.
//
// The law: after `whl abort`, a pane is booked dead only if the node
// confirmed it gone; every other pane is named and kept alive on the
// record — and a job whose own program is already dead gets the same
// close (the leak this replaced).
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { JobRecord } from "../../src/adapters/store.ts"
import { installFakeNode } from "./fake-node.ts"

const HOME = mkdtempSync(join(tmpdir(), "whl-abort-"))
process.env.AGENTIC_OS_HOME = HOME
const ROOT = join(import.meta.dirname, "..", "..")
const BIN = join(ROOT, "bin", "whitehartlane")
const NODE = installFakeNode("whl-abort-bin-")
const { attachPane, createJob, loadJob, openSession, pidAlive, readEvents, saveJob } = await import("../../src/adapters/store.ts")
const { liveDriver, readDriverLease } = await import("../../src/adapters/driver-lease.ts")

const ENV = (): NodeJS.ProcessEnv => ({
  AGENTIC_OS_HOME: HOME,
  AGENTIC_OS_NOTIFY: "0",
  PATH: NODE.bin,
  FAKE_NODE_CALLS: NODE.calls,
  FAKE_NODE_STATE: NODE.state,
})

const abort = (args: string[], extra: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, ["--experimental-strip-types", BIN, "abort", ...args], { cwd: ROOT, encoding: "utf8", env: { ...ENV(), ...extra } })

const dead = () => spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid!

function jobWith(panes: { label: string; pane: string }[], pid?: number): JobRecord {
  const session = openSession({ cwd: HOME })
  const job = createJob({ sid: session.id, stoodUpBy: "standalone", workflow: "fan-out", task: "abort test", runDir: true, pid })
  for (const p of panes) attachPane(job, p)
  return job
}

const record = (job: JobRecord) => loadJob(job.sid, job.id)!
const died = (job: JobRecord, label: string) => record(job).panes.find((p) => p.label === label)!.died

async function stopDriver(): Promise<void> {
  const lease = readDriverLease()
  if (lease && pidAlive(lease.pid)) {
    try {
      process.kill(lease.pid, "SIGTERM")
    } catch {
      /* already gone */
    }
    for (let i = 0; i < 100 && liveDriver() !== null; i++) await new Promise((r) => setTimeout(r, 50))
  }
}

test.beforeEach(() => {
  // every test starts with an empty store: a job left running by an
  // earlier test would otherwise be swept up by the next `--all`
  rmSync(join(HOME, "sessions"), { recursive: true, force: true })
  NODE.reset()
  return stopDriver()
})
test.after(async () => {
  await stopDriver()
  rmSync(HOME, { recursive: true, force: true })
  rmSync(NODE.bin, { recursive: true, force: true })
})

test("THE LEAK: a job whose program is already dead gets its panes closed; only a pane the node confirms is booked dead", () => {
  const job = jobWith(
    [
      { label: "w-a", pane: "wK:p1" },
      { label: "w-b", pane: "wK:p2" },
    ],
    dead(),
  )
  NODE.set(
    [
      { name: "w-a", pane_id: "wK:p1" },
      { name: "w-b", pane_id: "wK:p2" },
    ],
    ["wK:p1", "wK:p2"],
    ["wK:p2"],
  )

  const r = abort([job.id])

  assert.equal(r.status, 1, `exit says a pane survived\nstdout=${r.stdout}\nstderr=${r.stderr}`)
  assert.match(r.stdout, /abort: pane w-a closed — the node no longer lists it \(seen by the driver\)/)
  assert.match(r.stderr, /abort: pane w-b STILL ALIVE — .*\(pane wK:p2\)/)
  const after = record(job)
  assert.equal(after.state, "aborted")
  assert.equal(after.abort?.reason, "declined by user")
  assert.equal(after.abort?.panesRemaining, 1, "the receipt counts what the node kept, not what was asked")
  assert.ok(died(job, "w-a"))
  assert.equal(died(job, "w-b"), undefined, "a pane the node still lists is never booked dead")
  assert.equal(readEvents(job.sid).find((e) => e.kind === "pane.died")?.actor, "driver")
  const closed = NODE.callsMade().filter((c) => c.startsWith("pane close"))
  assert.deepEqual(closed, ["pane close wK:p1", "pane close wK:p2"], "the door asked the driver; the driver asked the node")
})

// a live orchestrator the way the door makes one: spawned detached by a
// process that then exits, so it is reaped the moment it dies — a child
// of this test process would sit as a zombie until the test yielded
function orphan(): number {
  const out = spawnSync(
    process.execPath,
    [
      "-e",
      `const { spawn } = require("node:child_process");
       const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
       child.unref();
       console.log(child.pid);`,
    ],
    { encoding: "utf8" },
  )
  return Number(out.stdout.trim())
}

// what the OLD abort left on disk when a registry retire was refused:
// every pane booked dead and "0 remaining", while the node still lists them
function bookAllDead(job: JobRecord): void {
  const rec = record(job)
  const at = new Date().toISOString()
  saveJob({
    ...rec,
    state: "aborted",
    finished: at,
    abort: { reason: `killed pid ${rec.pid ?? 0}`, panesRemaining: 0, finished: at },
    panes: rec.panes.map((p) => ({ ...p, died: at })),
  })
}

test("THE OLD LIE: a job the old abort booked fully dead, while the node still lists its panes", () => {
  const job = jobWith(
    [
      { label: "w-a", pane: "wK:p1" },
      { label: "w-b", pane: "wK:p2" },
    ],
    dead(),
  )
  bookAllDead(job)
  NODE.set(
    [
      { name: "w-a", pane_id: "wK:p1" },
      { name: "w-b", pane_id: "wK:p2" },
    ],
    ["wK:p1", "wK:p2"],
  )

  const r = abort([job.id])

  assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`)
  const closed = r.stdout.match(/abort: pane w-[ab] closed — the node no longer lists it \(seen by the driver\)/g) ?? []
  assert.equal(closed.length, 2, "both panes were really on the node, and both were closed")
  assert.equal(record(job).abort?.panesRemaining, 0)
  assert.ok(NODE.callsMade().includes("pane close wK:p1") && NODE.callsMade().includes("pane close wK:p2"))
})

test("the old lie, and the node will not let go of one: it is named STILL ALIVE and the record takes it back", () => {
  const job = jobWith(
    [
      { label: "w-a", pane: "wK:p1" },
      { label: "w-b", pane: "wK:p2" },
    ],
    dead(),
  )
  bookAllDead(job)
  NODE.set(
    [
      { name: "w-a", pane_id: "wK:p1" },
      { name: "w-b", pane_id: "wK:p2" },
    ],
    ["wK:p1", "wK:p2"],
    ["wK:p2"],
  )

  const r = abort([job.id])

  assert.equal(r.status, 1, `stdout=${r.stdout}\nstderr=${r.stderr}`)
  assert.match(r.stderr, /abort: pane w-b STILL ALIVE — .*\(pane wK:p2\)/)
  assert.equal(died(job, "w-b"), undefined, "the node lists it: the record no longer calls it dead")
  assert.ok(died(job, "w-a"))
  assert.equal(record(job).abort?.panesRemaining, 1)
  const alive = readEvents(job.sid).find((e) => e.kind === "pane.alive")
  assert.deepEqual([alive?.actor, alive?.label], ["driver", "w-b"])
})

test("a pane the record booked dead and the node does not list is confirmed gone by name — no id is trusted", () => {
  const job = jobWith([{ label: "w-a", pane: "wK:p1" }], dead())
  bookAllDead(job)
  // the old pane id now belongs to someone else's bare pane
  NODE.set([], ["wK:p1"])

  const r = abort([job.id])

  assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`)
  assert.match(r.stdout, /abort: pane w-a is not on the node — no agent of that name on the node/)
  assert.ok(!NODE.callsMade().some((c) => c.startsWith("pane close")), "a dead booking never closes a bare pane by id")
})

test("a live orchestrator is killed first, then its panes are closed and confirmed — exit 0", () => {
  const pid = orphan()
  try {
    assert.ok(pidAlive(pid), "premise: the orchestrator is alive")
    const job = jobWith([{ label: "w-a", pane: "wK:p1" }], pid)
    NODE.set([{ name: "w-a", pane_id: "wK:p1" }], ["wK:p1"])

    const r = abort([job.id])

    assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`)
    assert.equal(pidAlive(pid), false, "the orchestrator is dead")
    const after = record(job)
    assert.equal(after.abort?.reason, `killed pid ${pid}`)
    assert.equal(after.abort?.panesRemaining, 0)
    assert.ok(died(job, "w-a"), "the death the driver observed survived the door's own write")
    assert.match(r.stdout, /aborted .* \(killed orchestrator; sessions kept — continue resumes\)/)
  } finally {
    try {
      process.kill(pid, "SIGKILL")
    } catch {
      /* already dead */
    }
  }
})

test("a node that cannot be asked confirms nothing: every pane is named, none is booked dead", () => {
  const job = jobWith(
    [
      { label: "w-a", pane: "wK:p1" },
      { label: "w-b", pane: "wK:p2" },
    ],
    dead(),
  )
  NODE.set(
    [
      { name: "w-a", pane_id: "wK:p1" },
      { name: "w-b", pane_id: "wK:p2" },
    ],
    ["wK:p1", "wK:p2"],
    [],
    ["agent list"],
  )

  const r = abort([job.id])

  assert.equal(r.status, 1)
  assert.match(r.stderr, /abort: pane w-a NOT CONFIRMED — the node did not answer agent list/)
  assert.equal(record(job).abort?.panesRemaining, 2)
  assert.equal(died(job, "w-a"), undefined)
  assert.equal(died(job, "w-b"), undefined)
  assert.ok(!NODE.callsMade().some((c) => c.startsWith("pane close")), "nothing is closed blind")
})

test("with the driver off the door starts nothing, asks nothing, and books the truth", () => {
  const job = jobWith([{ label: "w-a", pane: "wK:p1" }], dead())
  NODE.set([{ name: "w-a", pane_id: "wK:p1" }], ["wK:p1"])

  const r = abort([job.id], { AGENTIC_OS_DRIVER: "0" })

  assert.equal(r.status, 1)
  assert.match(r.stderr, /abort: 1 pane\(s\) NOT CONFIRMED — the driver is off \(AGENTIC_OS_DRIVER=0\): w-a \(pane wK:p1\)/)
  assert.equal(record(job).abort?.panesRemaining, 1)
  assert.equal(liveDriver(), null)
  assert.deepEqual(NODE.callsMade(), [])
})

test("`--all`: every running job gets the same law; a retired job and a parked job are not touched", () => {
  const a = jobWith([{ label: "w-a", pane: "wK:p1" }], dead())
  const b = jobWith([{ label: "w-b", pane: "wK:p2" }], dead())
  const parked = jobWith([{ label: "w-p", pane: "wK:p3" }])
  saveJob({ ...parked, state: "paused", pause: { reason: "drained", panesRemaining: 1, at: new Date().toISOString() } })
  const old = jobWith([{ label: "w-r", pane: "wK:p9" }])
  saveJob({ ...old, state: "retired" })
  NODE.set(
    [
      { name: "w-a", pane_id: "wK:p1" },
      { name: "w-b", pane_id: "wK:p2" },
      { name: "w-p", pane_id: "wK:p3" },
    ],
    ["wK:p1", "wK:p2", "wK:p3"],
  )

  const r = abort(["--all"])

  assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`)
  assert.match(r.stdout, /abort --all: 2 running Job\(s\) handled; 1 parked Job\(s\) \(paused or orphaned\) left alone/)
  assert.equal(record(a).abort?.panesRemaining, 0)
  assert.equal(record(b).abort?.panesRemaining, 0)
  assert.ok(died(a, "w-a") && died(b, "w-b"))
  assert.equal(record(parked).state, "paused", "a parked job keeps its panes for continue")
  assert.equal(died(parked, "w-p"), undefined)
  assert.equal(record(old).state, "retired")
  assert.ok(!NODE.callsMade().includes("pane close wK:p3"))
})

test("`--all`: one job the oracle refuses does not stop the others, and the exit says so", () => {
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
  try {
    const a = jobWith([{ label: "w-a", pane: "wK:p1" }], dead())
    const b = jobWith([{ label: "w-b", pane: "wK:p2" }])
    // the principles-201 residue: a dead pid on the record, a live holder on the lease
    saveJob({
      ...b,
      pid: dead(),
      lease: {
        holder: `orchestrator pid=${holder.pid}`,
        epoch: 1,
        renewed: new Date().toISOString(),
        expires: new Date(Date.now() + 120_000).toISOString(),
      },
    })
    NODE.set(
      [
        { name: "w-a", pane_id: "wK:p1" },
        { name: "w-b", pane_id: "wK:p2" },
      ],
      ["wK:p1", "wK:p2"],
    )

    const r = abort(["--all"])

    assert.equal(r.status, 2, `stdout=${r.stdout}\nstderr=${r.stderr}`)
    assert.match(r.stderr, new RegExp(`abort: ${b.id} is held by a live orchestrator`))
    assert.equal(record(b).state, "running", "nothing was booked beside the live holder")
    assert.equal(record(a).state, "aborted", "the refusal of one job is not the refusal of the rest")
    assert.ok(!NODE.callsMade().includes("pane close wK:p2"), "the refused job's panes were never touched")
  } finally {
    holder.kill(9)
  }
})

test("an unknown job is refused by name; --all with nothing running is a clean no-op", () => {
  const r = abort(["j-nope"])
  assert.equal(r.status, 2)
  assert.match(r.stderr, /abort: no such Job 'j-nope'/)
  const all = abort(["--all"])
  assert.equal(all.status, 0)
  assert.equal(all.stdout.trim(), "abort --all: no running Job")
})
