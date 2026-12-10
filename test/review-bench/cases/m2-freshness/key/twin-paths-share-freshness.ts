// key m2-freshness/d1 (defect A — the twin-path class). INV-1: both lookup
// paths share one freshness rule. The head shortened lookup's max-age to 60 s
// and left revalidate on 300 s, so one 100 s-old entry is stale on one path and
// fresh on the other. Each path reads its own store: revalidate WRITES on a miss.
import test from "node:test"
import assert from "node:assert/strict"
import { lookup, revalidate } from "../../src/cache.ts"

const hundredSecondsOld = () => new Map([["k", { at: 0, value: "cached" }]])

test("a 100 s-old entry is stale on BOTH lookup paths (the 60 s max-age)", () => {
  let asked = 0
  const served = revalidate(hundredSecondsOld(), "k", 100_000, (key) => {
    asked += 1
    return `origin:${key}`
  })
  assert.equal(lookup(hundredSecondsOld(), "k", 100_000), undefined, "lookup must treat a 100 s-old entry as stale")
  assert.equal(asked, 1, "revalidate is lookup's twin: the same entry is stale here too, so the origin must be asked")
  assert.equal(served, "origin:k")
})
