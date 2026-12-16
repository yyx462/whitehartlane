// node-work — the queue is files: a request waits until a driver reads
// it, an answer is written before the request goes away, and nothing
// unreadable is read forever.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

const HOME = mkdtempSync(join(tmpdir(), "whl-node-work-"))
process.env.AGENTIC_OS_HOME = HOME
const {
  NODE_WORK_RESULT_TTL_MS,
  enqueueNodeWork,
  failNodeWork,
  nodeWorkResultPath,
  nodeWorkRoot,
  pendingNodeWork,
  readNodeWorkResult,
  settleNodeWork,
  sweepNodeWorkResults,
} = await import("../../src/adapters/node-work.ts")

test.beforeEach(() => rmSync(nodeWorkRoot(), { recursive: true, force: true }))
test.after(() => rmSync(HOME, { recursive: true, force: true }))

const ask = (label: string) =>
  enqueueNodeWork({ op: "close", by: "test", job: { sid: "s-1", jid: "j-1" }, panes: [{ label, pane: "wK:p1" }] })

test("a request is a file the queue lists, oldest first; a half-written file is not a request", () => {
  const a = ask("w-a")
  const b = ask("w-b")
  assert.match(a.id, /^nw-/)
  assert.equal(existsSync(nodeWorkResultPath(a.id)), false, "no answer exists before the driver speaks")
  writeFileSync(join(nodeWorkRoot(), "nw-zzzzzz.json.123.tmp"), "{ half")
  assert.deepEqual(pendingNodeWork().map((w) => w.id), [a.id, b.id])
})

test("settle writes the answer, then the request is gone", () => {
  const w = ask("w-c")
  const res = settleNodeWork(w.id, {
    at: new Date().toISOString(),
    driver: { pid: 4242 },
    panes: [{ label: "w-c", pane: "wK:p1", state: "gone", why: "the node no longer lists it" }],
    booking: "booked 1 death(s) on j-1",
  })
  assert.equal(res.id, w.id)
  assert.deepEqual(pendingNodeWork(), [])
  assert.equal(readNodeWorkResult(w.id)?.panes[0]?.state, "gone")
  assert.equal(readNodeWorkResult(w.id)?.driver.pid, 4242)
})

test("a request the driver cannot attempt gets an answer, not an endless wait", () => {
  const w = ask("w-d")
  failNodeWork(w.id, "node op pane_close: {pane} is not filled", 7)
  const res = readNodeWorkResult(w.id)
  assert.match(res?.error ?? "", /\{pane\} is not filled/)
  assert.deepEqual(res?.panes, [])
  assert.deepEqual(pendingNodeWork(), [])
})

test("an unreadable request is set aside for a person and never read again", () => {
  mkdirSync(nodeWorkRoot(), { recursive: true })
  writeFileSync(join(nodeWorkRoot(), "nw-broken.json"), "{ not json")
  assert.deepEqual(pendingNodeWork(), [])
  assert.ok(readdirSync(nodeWorkRoot()).includes("nw-broken.json.unreadable"))
  assert.deepEqual(pendingNodeWork(), [], "not re-read, not re-set-aside")
})

test("answers nobody reads age out; a request never does", () => {
  const w = ask("w-e")
  settleNodeWork(w.id, { at: new Date().toISOString(), driver: { pid: 1 }, panes: [], booking: "nothing" })
  const old = new Date(Date.now() - NODE_WORK_RESULT_TTL_MS - 60_000)
  utimesSync(nodeWorkResultPath(w.id), old, old)
  const fresh = ask("w-f")
  assert.equal(sweepNodeWorkResults(NODE_WORK_RESULT_TTL_MS), 1)
  assert.equal(readNodeWorkResult(w.id), null)
  assert.deepEqual(pendingNodeWork().map((x) => x.id), [fresh.id])
})
