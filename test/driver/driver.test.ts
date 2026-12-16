// driver — the loop, driven by hand against a scripted node. The law under
// test: the driver books a death only when the node stopped listing the
// pane, and a node that could not be asked never reads as a kill.
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { JobRecord } from "../../src/adapters/store.ts"
import type { NodeRunner } from "../../src/driver/driver.ts"

const HOME = mkdtempSync(join(tmpdir(), "whl-driver-"))
process.env.AGENTIC_OS_HOME = HOME
const { attachPane, createJob, killPane, loadJob, openSession, readEvents } = await import("../../src/adapters/store.ts")
const { enqueueNodeWork, pendingNodeWork, readNodeWorkResult } = await import("../../src/adapters/node-work.ts")
const { claimDriver, driverLeasePath, releaseDriver } = await import("../../src/adapters/driver-lease.ts")
const { createDriver } = await import("../../src/driver/driver.ts")
const { DEFAULT_NODE, HC_NODE } = await import("../../src/driver/node-config.ts")

test.after(() => rmSync(HOME, { recursive: true, force: true }))

// a scripted node: it lists agents and panes, closes what it is asked to
// close, and can be told to refuse one call or to keep one pane open
function fakeNode(start: { agents: { name: string; pane: string }[]; panes: string[] }, opts: { refuse?: string[]; stubborn?: string[] } = {}) {
  const state = structuredClone(start)
  const calls: string[][] = []
  const run: NodeRunner = (bin, args) => {
    calls.push([bin, ...args])
    const key = args.join(" ")
    if (opts.refuse?.includes(key)) return { status: 1, stdout: "" }
    if (key === "agent list") {
      return { status: 0, stdout: `${JSON.stringify({ id: "cli:agent:list", result: { agents: state.agents.map((a) => ({ name: a.name, pane_id: a.pane })) } })}\n` }
    }
    if (key === "pane list") {
      return { status: 0, stdout: `${JSON.stringify({ id: "cli:pane:list", result: { panes: state.panes.map((pane_id) => ({ pane_id })) } })}\n` }
    }
    if (args[0] === "pane" && args[1] === "close") {
      const id = args[2]
      if (opts.stubborn?.includes(id)) return { status: 1, stdout: "" }
      state.panes = state.panes.filter((p) => p !== id)
      state.agents = state.agents.filter((a) => a.pane !== id)
      return { status: 0, stdout: "{}\n" }
    }
    return { status: 1, stdout: "" }
  }
  return { run, calls, state }
}

const PID = 4242
function driverWith(run: NodeRunner) {
  const lines: string[] = []
  releaseDriver(PID)
  assert.equal(claimDriver(PID), true, "premise: the test driver holds its home")
  const driver = createDriver({ pid: PID, run, node: { ...DEFAULT_NODE, source: "test" }, log: (l) => lines.push(l) })
  return { driver, lines }
}

function jobWith(panes: { label: string; pane?: string }[], pid?: number): JobRecord {
  const session = openSession({ cwd: HOME })
  const job = createJob({ sid: session.id, stoodUpBy: "standalone", workflow: "fan-out", task: "driver test", runDir: true, pid })
  for (const p of panes) attachPane(job, p)
  return job
}

const ask = (job: JobRecord) =>
  enqueueNodeWork({
    op: "close",
    by: "test",
    job: { sid: job.sid, jid: job.id },
    panes: job.panes.map((p) => ({ label: p.label, pane: p.pane, open: p.died === undefined })),
  })

const dead = () => spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid!
const goneEvent = (job: JobRecord) => readEvents(job.sid).find((e) => e.kind === "pane.died")

test("a request written while no driver was alive is closed and booked at the first tick", () => {
  const job = jobWith([{ label: "w-a", pane: "wK:p1" }], dead())
  const work = ask(job)
  const node = fakeNode({ agents: [{ name: "w-a", pane: "wK:p1" }], panes: ["wK:p1"] })
  const { driver, lines } = driverWith(node.run)
  assert.deepEqual(pendingNodeWork().map((w) => w.id), [work.id], "premise: the request waited in the queue")

  assert.deepEqual(driver.tick(), { handled: 1 })

  const result = readNodeWorkResult(work.id)!
  assert.deepEqual(result.panes, [{ label: "w-a", pane: "wK:p1", state: "gone", why: "the node no longer lists it", closed: true }])
  assert.equal(result.booking, `booked 1 death(s) and 0 back alive on ${job.id}`)
  assert.deepEqual(pendingNodeWork(), [], "the request is settled")
  // the record says what the node said, and the trace says who saw it
  const after = loadJob(job.sid, job.id)!
  assert.ok(after.panes[0]!.died, "the pane is booked dead")
  assert.equal(goneEvent(after)?.actor, "driver")
  assert.equal(goneEvent(after)?.why, "the node no longer lists it")
  // ask, close, ask again — the death is observed, never assumed
  assert.deepEqual(
    node.calls.map((c) => c.slice(1).join(" ")),
    ["agent list", "pane list", "pane close wK:p1", "agent list", "pane list"],
  )
  assert.equal(lines.length, 1)
  assert.match(lines[0]!, new RegExp(`request ${work.id} \\(close, 1 pane\\(s\\)\\) — w-a gone; booked 1 death`))
})

test("a pane the node will not close stays alive, is named alive, and is never booked dead", () => {
  const job = jobWith([{ label: "w-a", pane: "wK:p1" }, { label: "w-b", pane: "wK:p2" }])
  const work = ask(job)
  const node = fakeNode(
    { agents: [{ name: "w-a", pane: "wK:p1" }, { name: "w-b", pane: "wK:p2" }], panes: ["wK:p1", "wK:p2"] },
    { stubborn: ["wK:p2"] },
  )
  const { driver } = driverWith(node.run)
  driver.tick()

  const result = readNodeWorkResult(work.id)!
  assert.deepEqual(
    result.panes.map((p) => [p.label, p.state]),
    [["w-a", "gone"], ["w-b", "alive"]],
  )
  assert.match(result.panes[1]!.why, /still/)
  assert.equal(result.booking, `booked 1 death(s) and 0 back alive on ${job.id}`)
  const after = loadJob(job.sid, job.id)!
  assert.ok(after.panes.find((p) => p.label === "w-a")!.died)
  assert.equal(after.panes.find((p) => p.label === "w-b")!.died, undefined, "a live pane is never booked dead")
})

test("a node that cannot be asked answers UNKNOWN and books nothing — never a death", () => {
  const job = jobWith([{ label: "w-a", pane: "wK:p1" }])
  const work = ask(job)
  const node = fakeNode({ agents: [{ name: "w-a", pane: "wK:p1" }], panes: ["wK:p1"] }, { refuse: ["agent list"] })
  const { driver } = driverWith(node.run)
  driver.tick()

  const result = readNodeWorkResult(work.id)!
  assert.deepEqual(result.panes, [{ label: "w-a", pane: "wK:p1", state: "unknown", why: "the node did not answer agent list" }])
  assert.equal(result.booking, `booked 0 death(s) and 0 back alive on ${job.id}`)
  assert.equal(loadJob(job.sid, job.id)!.panes[0]!.died, undefined)
  assert.ok(!node.calls.some((c) => c[2] === "close"), "nothing was closed on a node that did not answer")
})

test("a dead orchestrator is no obstacle; a live one is — nothing is written under a live writer", () => {
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
  try {
    const job = jobWith([{ label: "w-a", pane: "wK:p1" }], holder.pid)
    const work = ask(job)
    const node = fakeNode({ agents: [{ name: "w-a", pane: "wK:p1" }], panes: ["wK:p1"] })
    const { driver } = driverWith(node.run)
    driver.tick()
    // the pane IS closed at the node — the request does not wait on the job
    assert.equal(readNodeWorkResult(work.id)!.panes[0]!.state, "gone")
    assert.equal(readNodeWorkResult(work.id)!.booking, `nothing booked — orchestrator pid ${holder.pid} is alive (one writer per job)`)
    assert.equal(loadJob(job.sid, job.id)!.panes[0]!.died, undefined)
  } finally {
    holder.kill(9)
  }
})

test("a booked pane id that now hosts a stranger is spared, and our own pane is booked gone", () => {
  const job = jobWith([{ label: "w-a", pane: "wK:p1" }], dead())
  const work = ask(job)
  const node = fakeNode({ agents: [{ name: "w-someone-else", pane: "wK:p1" }], panes: ["wK:p1"] })
  const { driver } = driverWith(node.run)
  driver.tick()

  const [o] = readNodeWorkResult(work.id)!.panes
  assert.equal(o!.state, "reused")
  assert.match(o!.why, /now hosts "w-someone-else" — spared/)
  assert.ok(!node.calls.some((c) => c[2] === "close"), "the stranger's pane was not closed")
  const after = loadJob(job.sid, job.id)!
  assert.ok(after.panes[0]!.died, "our pane is gone — the id belongs to someone else now")
  assert.equal(goneEvent(after)?.why, o!.why)
})

test("a pane with no booked id (the old spawn path) is found by name through the node", () => {
  const job = jobWith([{ label: "w-a" }])
  const work = ask(job)
  const node = fakeNode({ agents: [{ name: "w-a", pane: "wK:p7" }], panes: ["wK:p7", "wK:p8"] })
  const { driver } = driverWith(node.run)
  driver.tick()

  assert.deepEqual(readNodeWorkResult(work.id)!.panes, [{ label: "w-a", pane: "wK:p7", state: "gone", why: "the node no longer lists it", closed: true }])
  assert.deepEqual(node.calls[2], ["herdr", "pane", "close", "wK:p7"])
  assert.ok(loadJob(job.sid, job.id)!.panes[0]!.died)
})

test("THE OLD LIE: panes an abort booked dead that the node still lists are closed by name; one that survives is booked back alive", () => {
  const job = jobWith(
    [
      { label: "w-a", pane: "wK:p1" },
      { label: "w-b", pane: "wK:p2" },
    ],
    dead(),
  )
  // what the old abort left: every pane booked dead, "0 remaining"
  killPane(job, "w-a")
  killPane(job, "w-b")
  const work = ask(job)
  assert.deepEqual(work.panes.map((p) => p.open), [false, false], "the record says neither is open")
  const node = fakeNode(
    { agents: [{ name: "w-a", pane: "wK:p1" }, { name: "w-b", pane: "wK:p2" }], panes: ["wK:p1", "wK:p2"] },
    { stubborn: ["wK:p2"] },
  )
  const { driver } = driverWith(node.run)
  driver.tick()

  const result = readNodeWorkResult(work.id)!
  assert.deepEqual(
    result.panes.map((p) => [p.label, p.state, p.closed]),
    [
      ["w-a", "gone", true],
      ["w-b", "alive", true],
    ],
  )
  assert.equal(result.booking, `booked 0 death(s) and 1 back alive on ${job.id}`)
  const after = loadJob(job.sid, job.id)!
  assert.ok(after.panes.find((p) => p.label === "w-a")!.died, "closed: it stays dead")
  assert.equal(after.panes.find((p) => p.label === "w-b")!.died, undefined, "still listed: the record takes it back")
  assert.deepEqual(
    readEvents(job.sid).filter((e) => e.kind === "pane.alive").map((e) => [e.actor, e.label]),
    [["driver", "w-b"]],
  )
})

test("a look only asks the node: nothing is closed, nothing is booked, the answer is the node's own list", () => {
  const work = enqueueNodeWork({ op: "look", by: "audit", panes: [] })
  const node = fakeNode({ agents: [{ name: "w-a", pane: "wK:p1" }], panes: ["wK:p1", "wK:p2"] })
  const { driver, lines } = driverWith(node.run)
  assert.deepEqual(driver.tick(), { handled: 1 })

  const result = readNodeWorkResult(work.id)!
  assert.deepEqual(result.node, { agents: [{ name: "w-a", pane: "wK:p1" }], panes: ["wK:p1", "wK:p2"] })
  assert.deepEqual(result.panes, [])
  assert.equal(result.booking, "nothing booked — the node was only asked")
  assert.deepEqual(node.calls.map((c) => c.slice(1).join(" ")), ["agent list", "pane list"], "asked once each, nothing else")
  assert.match(lines[0]!, new RegExp(`request ${work.id} \\(look, 0 pane\\(s\\)\\) — nothing to do; nothing booked — the node was only asked`))
})

test("a look at a node that cannot be asked answers nulls — never an empty list", () => {
  const work = enqueueNodeWork({ op: "look", by: "audit", panes: [] })
  const node = fakeNode({ agents: [{ name: "w-a", pane: "wK:p1" }], panes: ["wK:p1"] }, { refuse: ["agent list"] })
  const { driver } = driverWith(node.run)
  driver.tick()

  const view = readNodeWorkResult(work.id)!.node!
  assert.equal(view.agents, null, "null — a reader cannot mistake 'not asked' for 'nothing alive'")
  assert.deepEqual(view.panes, ["wK:p1"])
})

test("an op the driver does not know gets an answer naming it — once", () => {
  const work = enqueueNodeWork({ op: "fly", by: "someone", panes: [] } as never)
  const { driver } = driverWith(fakeNode({ agents: [], panes: [] }).run)
  assert.deepEqual(driver.tick(), { handled: 1 })
  assert.match(readNodeWorkResult(work.id)!.error ?? "", /unknown op "fly"/)
  assert.deepEqual(driver.tick(), { handled: 0 })
})

test("a request that throws gets an answer naming the error — once, never a spin", () => {
  const job = jobWith([{ label: "w-a", pane: "wK:p1" }])
  const work = ask(job)
  const listed = { agents: [{ name: "w-a", pane: "wK:p1" }], panes: ["wK:p1"] }
  const node = fakeNode(listed)
  const { lines } = driverWith(node.run)
  // a template the loader would refuse, handed straight to the loop: the
  // pane IS ours and listed, so the close is attempted — and throws
  const broken = createDriver({
    pid: PID,
    run: node.run,
    node: { ...DEFAULT_NODE, source: "test", ops: { ...DEFAULT_NODE.ops, pane_close: ["pane", "close", "{nope}"] } },
    log: (l) => lines.push(l),
  })
  assert.deepEqual(broken.tick(), { handled: 1 })
  const result = readNodeWorkResult(work.id)!
  assert.match(result.error ?? "", /\{nope\} is not filled/)
  assert.deepEqual(result.panes, [])
  assert.deepEqual(broken.tick(), { handled: 0 }, "the failed request is not re-read forever")
  assert.match(lines.at(-1) ?? "", /NOT attempted/)
})

test("the tick stops the driver when its home is gone, or when another driver holds it", () => {
  const { driver } = driverWith(fakeNode({ agents: [], panes: [] }).run)
  const elsewhere = mkdtempSync(join(tmpdir(), "whl-driver-elsewhere-"))
  try {
    process.env.AGENTIC_OS_HOME = elsewhere
    const ghost = createDriver({ pid: PID, run: fakeNode({ agents: [], panes: [] }).run, log: () => {} })
    rmSync(elsewhere, { recursive: true, force: true })
    assert.deepEqual(ghost.tick(), { handled: 0, stopped: `the home ${elsewhere} is gone` })
  } finally {
    process.env.AGENTIC_OS_HOME = HOME
  }
  writeFileSync(driverLeasePath(), JSON.stringify({ pid: process.pid, started: new Date().toISOString(), renewed: new Date().toISOString() }))
  assert.deepEqual(driver.tick(), { handled: 0, stopped: "another driver holds this home" })
})

test("HC_NODE observes live (including blocked) hc terminals via ls --json, closes via hc kill, and confirms gone", () => {
  const job = jobWith([{ label: "w-task-mxpi3qmj", pane: "w-task-mxpi3qmj" }], dead())
  const work = ask(job)
  const terminals = [
    { address: "t3r", name: "w-task-mxpi3qmj", agent: "opencode", state: "live", status: "blocked" },
    { address: "t3s", name: "w-task-mxpic98e", agent: "opencode", state: "live", status: "working" },
  ]
  const calls: string[][] = []
  const run: NodeRunner = (bin, args) => {
    calls.push([bin, ...args])
    if (args[0] === "ls" && args[1] === "--json") {
      return { status: 0, stdout: JSON.stringify({ terminals }) }
    }
    if (args[0] === "kill") {
      const idx = terminals.findIndex((t) => t.address === args[1])
      if (idx >= 0) terminals.splice(idx, 1)
      return { status: 0, stdout: "" }
    }
    return { status: 1, stdout: "" }
  }
  releaseDriver(process.pid)
  releaseDriver(PID)
  assert.equal(claimDriver(PID), true)
  const driver = createDriver({ pid: PID, run, node: { ...HC_NODE, source: "test-hc" }, log: () => {} })
  assert.deepEqual(driver.tick(), { handled: 1 })

  const result = readNodeWorkResult(work.id)!
  assert.deepEqual(result.panes, [
    { label: "w-task-mxpi3qmj", pane: "t3r", state: "gone", why: "the node no longer lists it", closed: true },
  ])
  assert.equal(result.booking, `booked 1 death(s) and 0 back alive on ${job.id}`)
  // single ls --json per observe + kill t3r + single ls --json to confirm gone
  assert.deepEqual(calls, [
    ["hc", "ls", "--json"],
    ["hc", "kill", "t3r"],
    ["hc", "ls", "--json"],
  ])
  assert.equal(terminals.length, 1)
  assert.equal(terminals[0]!.address, "t3s", "sibling terminal is untouched")
})
