// key c3-discount/d1 — INV-1: total() of an empty cart is 0, under every
// option combination. On the head the empty path returns the discount itself.
import test from "node:test"
import assert from "node:assert/strict"
import { total } from "../../src/total.ts"

test("an empty cart totals 0 whatever the discount", () => {
  assert.equal(total([], 10), 0, "INV-1 / INV-2: options never leak into the empty path's return value")
})
