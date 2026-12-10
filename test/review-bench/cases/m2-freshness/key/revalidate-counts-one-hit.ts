// key m2-freshness/d2 (defect B — a different file). INV-2: a hit counter
// counts each lookup exactly once. On the head the revalidate path records the
// hit itself and again inside touch().
import test from "node:test"
import assert from "node:assert/strict"
import { lookup, revalidate } from "../../src/cache.ts"
import { hitsOf, resetStats } from "../../src/stats.ts"

test("one lookup records exactly one hit on its own path", () => {
  resetStats()
  const store = new Map([["k", { at: 0, value: "cached" }]])
  revalidate(store, "k", 0, () => "origin")
  lookup(store, "k", 0)
  assert.equal(hitsOf("revalidate"), 1, "INV-2: the revalidate path counted one lookup twice")
  assert.equal(hitsOf("lookup"), 1, "INV-2: one lookup, one hit")
})
