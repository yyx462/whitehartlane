// close — the law "a pane is gone only when the node stopped listing
// it", pinned on literals: every way a node can answer, and the three
// answers that are never a death.
import assert from "node:assert/strict"
import test from "node:test"
import { judgeAfter, targetFor, type NodeView } from "../../src/driver/close.ts"

const asked = (agents: { name: string; pane: string }[], panes: string[]): NodeView => ({ agents, panes })
const listed = (pane: string, name: string, all: string[] = [pane]) => asked([{ name, pane }], all)

test("a node that did not answer is UNKNOWN — never a death", () => {
  assert.deepEqual(targetFor({ label: "w-a", pane: "wK:p1" }, { agents: null, panes: [] }), {
    state: "unknown",
    why: "the node did not answer agent list",
  })
})

test("the name is the identity: the agent's live pane is the one to close, booked id or not", () => {
  assert.deepEqual(targetFor({ label: "w-a" }, listed("wK:p9", "w-a")), { close: "wK:p9" })
  // a stale booked id loses to where the agent actually lives
  assert.deepEqual(targetFor({ label: "w-a", pane: "wK:p1" }, listed("wK:p9", "w-a", ["wK:p1", "wK:p9"])), { close: "wK:p9" })
})

test("no agent of that name and no booked id: it is not on the node", () => {
  assert.deepEqual(targetFor({ label: "w-a" }, asked([], [])), { state: "gone", why: "no agent of that name on the node" })
})

test("a booked id the node does not list is gone; a node that cannot list is unknown", () => {
  assert.deepEqual(targetFor({ label: "w-a", pane: "wK:p1" }, asked([], ["wK:p2"])), {
    state: "gone",
    why: "pane wK:p1 is not on the node",
  })
  assert.deepEqual(targetFor({ label: "w-a", pane: "wK:p1" }, { agents: [], panes: null }), {
    state: "unknown",
    why: "the node did not answer pane list",
  })
})

test("a booked id that now hosts ANOTHER agent is a stranger's pane — spared", () => {
  const t = targetFor({ label: "w-a", pane: "wK:p1" }, listed("wK:p1", "w-stranger"))
  assert.equal("close" in t, false)
  assert.equal(t.state, "reused")
  assert.match(t.why, /hosts "w-stranger" — spared/)
})

test("our booked pane with no agent in it is ours to close — a bare shell", () => {
  assert.deepEqual(targetFor({ label: "w-a", pane: "wK:p1" }, asked([], ["wK:p1"])), { close: "wK:p1" })
})

test("after the close: gone only when neither the name nor a pane id is listed", () => {
  assert.deepEqual(judgeAfter("w-a", ["wK:p1"], asked([], ["wK:p2"])), { state: "gone", why: "the node no longer lists it" })
  assert.deepEqual(judgeAfter("w-a", ["wK:p1"], listed("wK:p2", "w-a")), { state: "alive", why: "its agent is still on the node" })
  assert.deepEqual(judgeAfter("w-a", ["wK:p1"], asked([], ["wK:p1"])), { state: "alive", why: "pane wK:p1 is still listed" })
})

test("after the close: a node that did not answer is UNKNOWN — a refused close never reads as a kill", () => {
  const unknown = { state: "unknown", why: "the node did not answer after the close" }
  assert.deepEqual(judgeAfter("w-a", ["wK:p1"], null), unknown)
  assert.deepEqual(judgeAfter("w-a", ["wK:p1"], { agents: null, panes: [] }), unknown)
  assert.deepEqual(judgeAfter("w-a", ["wK:p1"], { agents: [], panes: null }), unknown)
})
