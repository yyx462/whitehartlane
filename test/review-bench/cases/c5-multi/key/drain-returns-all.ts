// key c5-multi/d1 — INV-1: drain() returns ALL queued items in order, none
// dropped. On the head it keeps the last slot "clear" and loses the item.
import test from "node:test"
import assert from "node:assert/strict"
import { drain } from "../../src/queue.ts"

test("drain returns every queued item", () => {
  const q = [1, 2, 3]
  assert.deepEqual(drain(q), [1, 2, 3], "INV-1: none dropped")
  assert.deepEqual(q, [], "and the queue is left empty")
})
