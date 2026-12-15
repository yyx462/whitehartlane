// door-reads-node — the real door's observation verbs (audit, sweep,
// doctor) with a real driver they start themselves, against a scripted
// node that is the only node on PATH — and a scripted REGISTRY on the
// same PATH that must never be called.
//
// The receipt this replaces: a registry that listed 55 panes the node no
// longer had, and whose header lines the door read as 106 more.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { JobRecord } from "../../src/adapters/store.ts"
import { installFakeNode } from "./fake-node.ts"

const HOME = mkdtempSync(join(tmpdir(), "whl-door-"))
process.env.AGENTIC_OS_HOME = HOME
const ROOT = join(import.meta.dirname, "..", "..")
const BIN = join(ROOT, "bin", "whitehartlane")
const NODE = installFakeNode("whl-door-bin-")
const SHEP_CALLS = join(NODE.bin, "shep-calls.log")
// a registry that still lists a ghost — what the door used to read
writeFileSync(
  join(NODE.bin, "shep"),
  `#!${process.execPath}
require("node:fs").appendFileSync(process.env.FAKE_SHEP_CALLS, process.argv.slice(2).join(" ") + "\\n")
if (process.argv[2] === "status") {
  console.log("scope: wB-pE (MASTER PANE DEAD — orphaned; adopt: shep adopt wB-pE) — 0 tracked")
  console.log("name                   pane     state  since")
  console.log("w-ghost-mxdead00  wK:pZZ  -      2026-10-30T16:15:04+0800")
}
`,
)
const { attachPane, createJob, loadJob, openSession, pidAlive, readEvents, saveJob } = await import("../../src/adapters/store.ts")
const { readDriverLease } = await import("../../src/adapters/driver-lease.ts")

const ENV = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  AGENTIC_OS_HOME: HOME,
  AGENTIC_OS_NOTIFY: "0",
  PATH: NODE.bin,
  FAKE_NODE_CALLS: NODE.calls,
  FAKE_NODE_STATE: NODE.state,
  FAKE_SHEP_CALLS: SHEP_CALLS,
  ...extra,
})

const verb = (name: string, extra: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, ["--experimental-strip-types", BIN, name], { cwd: ROOT, encoding: "utf8", env: ENV(extra) })

const registryAsked = () => (existsSync(SHEP_CALLS) ? readFileSync(SHEP_CALLS, "utf8").trim().split("\n") : [])
const nodePanes = () => (JSON.parse(readFileSync(NODE.state, "utf8")) as { panes: string[] }).panes

function jobWith(panes: { label: string; pane: string }[]): JobRecord {
  const session = openSession({ cwd: HOME })
  const job = createJob({ sid: session.id, stoodUpBy: "standalone", workflow: "fan-out", task: "door reads node", runDir: true })
  for (const p of panes) attachPane(job, p)
  return job
}

async function stopDriver(): Promise<void> {
  const lease = readDriverLease()
  if (lease && pidAlive(lease.pid)) {
    try {
      process.kill(lease.pid, "SIGTERM")
    } catch {
      /* already gone */
    }
    for (let i = 0; i < 100 && readDriverLease() !== null; i++) await new Promise((r) => setTimeout(r, 50))
  }
}

test.beforeEach(() => {
  rmSync(join(HOME, "sessions"), { recursive: true, force: true })
  rmSync(SHEP_CALLS, { force: true })
  NODE.reset()
  return stopDriver()
})
test.after(async () => {
  await stopDriver()
  rmSync(HOME, { recursive: true, force: true })
  rmSync(NODE.bin, { recursive: true, force: true })
})

test("audit: what is alive is what the NODE lists; a look touches nothing and never asks the registry", () => {
  jobWith([{ label: "w-a", pane: "wK:p1" }])
  NODE.set([{ name: "w-a", pane_id: "wK:p1" }], ["wK:p1", "wK:p2"])

  const r = verb("audit")

  assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`)
  assert.match(r.stdout, /panes on the node: 2; agents: 1; admitted by Jobs: 1/)
  assert.match(r.stdout, /Jobs book 1 open pane\(s\); 1 of them are on the node/)
  assert.match(r.stdout, /audit: clean/)
  assert.doesNotMatch(r.stdout, /ghost|scope:/, "the registry's word is not reported")
  assert.deepEqual(registryAsked(), [], "the door never asked the registry")
  assert.ok(!NODE.callsMade().some((c) => c.startsWith("pane close")), "a look closes nothing")
})

test("audit: an agent on the node that no Job books is UNADMITTED, and the exit says so", () => {
  NODE.set([{ name: "w-stray", pane_id: "wK:p9" }], ["wK:p9"])

  const r = verb("audit")

  assert.equal(r.status, 1)
  assert.match(r.stdout, /UNADMITTED w-stray \(wK:p9\) — live on the node, booked by no Job/)
  assert.match(r.stdout, /audit: 1 unadmitted, 0 stalled, 0 out-of-band/)
})

test("audit: a node that cannot be asked is exit 2 and named — never a clean bill", () => {
  NODE.set([{ name: "w-a", pane_id: "wK:p1" }], ["wK:p1"], [], ["agent list"])

  const r = verb("audit")

  assert.equal(r.status, 2, `stdout=${r.stdout}\nstderr=${r.stderr}`)
  assert.match(r.stderr, /audit: the node was not asked — it did not answer agent list/)
  assert.doesNotMatch(r.stdout, /audit: clean/)

  const off = verb("audit", { AGENTIC_OS_DRIVER: "0" })
  assert.equal(off.status, 2)
  assert.match(off.stderr, /audit: the node was not asked — the driver is off/)
})

test("sweep: a dead Job's pane the node still lists is closed through the driver; a parked Job's pane is left", () => {
  const dead = jobWith([{ label: "w-r", pane: "wK:p3" }])
  saveJob({ ...loadJob(dead.sid, dead.id)!, state: "retired" })
  const parked = jobWith([{ label: "w-p", pane: "wK:p4" }])
  saveJob({ ...loadJob(parked.sid, parked.id)!, state: "orphaned", orphan: { reason: "orchestrator gone", panesRemaining: 1, at: new Date().toISOString() } })
  NODE.set(
    [
      { name: "w-r", pane_id: "wK:p3" },
      { name: "w-p", pane_id: "wK:p4" },
      { name: "w-orphan", pane_id: "wK:p5" },
    ],
    ["wK:p3", "wK:p4", "wK:p5"],
  )

  const r = verb("sweep")

  assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`)
  assert.match(r.stdout, new RegExp(`retro: closed w-r — job ${dead.id} is retired \\(terminal, not continuable\\)`))
  assert.match(r.stdout, /retro: closed w-orphan — no Job record claims it — whl chrome with no owner/)
  assert.match(r.stdout, /sweep: 2 dead pane\(s\) closed \(retro, #143\)/)
  assert.deepEqual(nodePanes(), ["wK:p4"], "the parked Job's pane is restart material — it stays")
  assert.ok(loadJob(dead.sid, dead.id)!.panes[0]!.died, "the death is on the dead Job's record")
  assert.equal(readEvents(dead.sid).find((e) => e.kind === "pane.died")?.actor, "driver")
  assert.equal(loadJob(parked.sid, parked.id)!.panes[0]!.died, undefined)
  assert.deepEqual(registryAsked(), [])
})

test("sweep: a pane the node will not release is named, and the exit is 1", () => {
  const dead = jobWith([{ label: "w-r", pane: "wK:p3" }])
  saveJob({ ...loadJob(dead.sid, dead.id)!, state: "retired" })
  NODE.set([{ name: "w-r", pane_id: "wK:p3" }], ["wK:p3"], ["wK:p3"])

  const r = verb("sweep")

  assert.equal(r.status, 1, `stdout=${r.stdout}\nstderr=${r.stderr}`)
  assert.match(r.stderr, /retro: w-r NOT closed \(alive: .*\) — job .* is retired/)
  assert.match(r.stdout, /sweep: 1 dead pane\(s\) NOT closed \(retro\)/)
})

test("sweep with the driver off asks nothing and closes nothing", () => {
  const dead = jobWith([{ label: "w-r", pane: "wK:p3" }])
  saveJob({ ...loadJob(dead.sid, dead.id)!, state: "retired" })
  NODE.set([{ name: "w-r", pane_id: "wK:p3" }], ["wK:p3"])

  const r = verb("sweep", { AGENTIC_OS_DRIVER: "0" })

  assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`)
  assert.match(r.stdout, /sweep: the node was not asked \(the driver is off \(AGENTIC_OS_DRIVER=0\)\) — no pane is counted live, none is closed/)
  assert.deepEqual(nodePanes(), ["wK:p3"])
  assert.deepEqual(NODE.callsMade(), [])
})

test("doctor: the node is asked through the driver, and its own list is what the doctor reports", () => {
  NODE.set([{ name: "w-a", pane_id: "wK:p1" }], ["wK:p1", "wK:p2"])

  const r = verb("doctor")

  assert.match(r.stdout, /ok\s+node — asked through the driver: 2 pane\(s\), 1 agent\(s\)/, `stdout=${r.stdout}\nstderr=${r.stderr}`)
  assert.doesNotMatch(r.stdout, /ghost|scope:/)
  assert.deepEqual(registryAsked(), [])

  const off = verb("doctor", { AGENTIC_OS_DRIVER: "0" })
  assert.match(off.stdout, /ok\s+node — not asked — the driver is off/)
})
