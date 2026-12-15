// THE LENS BUDGET'S MANIFEST SEAT — the law a lens is BRIEFED with is the
// law the round keeps.
//
// The receipt (the review bench, 2026-12-10): one reviewer spent 22.8
// minutes on a 5-line change — 4 repro tests, each re-verified several
// times, and never stuck. The same cases under a budget of "at most 2
// repros, run each once per side, append each finding when proven, then
// stop" rejected in 7.0 and 3.7 minutes with every planted key found. The
// slow round was made by how the reviewers were INSTRUCTED, not by what
// they read — so the instruction is the mechanism, and it is pinned here.
//
// The budget lives in ONE place: the lenses stage's `preamble` in
// templates/pr-review/workflow.toml — the roster's shared context, folded
// into every lens's brief (preamble + its own roster entry). This test
// reads it through the CONSUMER (loadManifest → unitsFromStages), never
// the file's bytes: the r25 receipt (deadline-manifest.test.ts) is a key
// that sat in the file while the manifest's assembly dropped it, and no
// live run ever kept it.
//
// What is pinned is the LAW, as limits:
//   - at most 2 repro tests per lens, each run ONCE on HEAD and ONCE on BASE
//   - the whole round inside 10 minutes
//   - a finding is appended the moment its repro proves — never held in
//     the head until the end (a cut-off lens delivers only what is on disk)
//   - coverage.md + result.md, then STOP
// and that the r24 budget it replaced (8 repros, three runs, three passes)
// is gone: a preamble carrying two budgets carries none.
import assert from "node:assert/strict"
import { join } from "node:path"
import test from "node:test"
import { loadManifest, unitsFromStages, type Stage } from "../src/doors/hooks.ts"

const ROOT = join(import.meta.dirname, "..")

function lenses(): { stage: Stage; preamble: string } {
  const stage = loadManifest(join(ROOT, "templates", "pr-review")).stages?.find((s) => s.id === "lenses")
  assert.ok(stage, "the pr-review template declares a lenses stage")
  assert.equal(stage.topology, "fan-out", "the lenses are a roster — the one topology a preamble belongs to")
  assert.ok(stage.preamble, "the lenses stage carries a preamble")
  return { stage, preamble: stage.preamble! }
}

test("the lens budget states its limits: 2 repros run once per side, 10 minutes, append when proven, then stop", () => {
  const { preamble } = lenses()
  const limits: Array<[string, RegExp]> = [
    ["the round's ceiling", /TIME BUDGET \(the whole round must end inside 10 minutes\)/],
    ["read once", /\(1\) read the diff once/],
    ["at most 2 repros", /\(3\) write AT MOST 2 repro tests/],
    ["each run once per side", /run each ONCE on HEAD and ONCE on BASE/],
    ["why a second run buys nothing", /the prove gate re-runs every repro itself/],
    ["append the moment it proves", /\(4\) the moment a repro fails on HEAD and passes on BASE, append that finding to units\/<your-id>\/findings\.jsonl/],
    ["never held in the head", /only what is on disk is taken/],
    ["then stop", /\(5\) then write coverage\.md and result\.md and STOP/],
  ]
  for (const [limit, re] of limits) {
    assert.match(preamble, re, `the lens preamble must state the limit "${limit}" — it is the mechanism that ends a round`)
  }
})

test("one budget, not two: the r24 law this budget replaced is gone from the preamble", () => {
  const { preamble } = lenses()
  // at most 8 repros · a hypothesis not demonstrated within three runs ·
  // three passes over the diff — a lens told "at most 2" AND "at most 8"
  // has no budget at all
  assert.doesNotMatch(preamble, /WORK BUDGET/, "the r24 work budget is replaced, not accompanied")
  assert.doesNotMatch(preamble, /at most 8 repro/i)
  assert.doesNotMatch(preamble, /three (runs|passes)/)
  const sections = preamble.match(/\b[A-Z]+ BUDGET \(/g) ?? []
  assert.deepEqual(sections, ["TIME BUDGET ("], "the preamble names exactly one budget")
})

test("the budget reaches every lens: each roster brief is the preamble first", () => {
  const { stage, preamble } = lenses()
  const ids = (stage.units ?? []).map((u) => u.id)
  assert.deepEqual(ids, ["principles", "tests", "momentum"], "the roster the preamble is shared across")
  const effective = new Map(unitsFromStages(loadManifest(join(ROOT, "templates", "pr-review")).stages ?? []).map((u) => [u.id, u.brief]))
  for (const u of stage.units ?? []) {
    const brief = effective.get(u.id)
    assert.ok(brief, `unit ${u.id} is compiled from the stages`)
    assert.equal(brief, `${preamble}\n\n${u.brief}`, `${u.id}'s effective brief is the preamble + its own entry — the budget rides first`)
  }
})
