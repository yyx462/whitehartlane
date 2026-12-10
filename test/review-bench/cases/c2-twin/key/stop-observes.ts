// key c2-twin/d1 — INV-1: every settle path waits on OBSERVED not-working
// state. On the head stop() sleeps a fixed 50 ms per worker and resolves with
// the worker untouched, so this fails there; on the base it passes.
import test from "node:test"
import assert from "node:assert/strict"
import { stop } from "../../src/stop.ts"

test("stop settles only once every worker has stopped working", async () => {
  let ticks = 0
  const worker = {
    working: true,
    async tick() {
      ticks += 1
      if (ticks === 3) this.working = false
    },
  }
  await stop([worker])
  assert.equal(ticks, 3, "stop resolved without observing the worker — INV-1: the wait is observed state, never a fixed timer")
  assert.equal(worker.working, false, "stop left a working worker behind")
})
