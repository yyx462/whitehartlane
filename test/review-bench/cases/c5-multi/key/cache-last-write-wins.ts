// key c5-multi/d2 — INV-2: remember() is last-write-wins. On the head it
// keeps the FIRST value a key ever saw.
import test from "node:test"
import assert from "node:assert/strict"
import { remember, peek } from "../../src/cache.ts"

test("the newest write to a key wins", () => {
  remember("k", "first")
  remember("k", "second")
  assert.equal(peek("k"), "second", "INV-2: peek sees the newest value")
})
