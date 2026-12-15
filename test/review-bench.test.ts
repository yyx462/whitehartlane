// test/review-bench.test.ts — the review bench's own lane (README:
// test/review-bench/). Zero tokens, no agents: `live` is the one verb this file
// never calls — its safety rail and its parsing are pinned on their own.
//   1. the pool proves what it claims (seeded/control keys; history and loop
//      need bundles + npm ci — `bench check --all` before a live lane)
//   2. the rehearsal: the REAL chain on scripted minds — the §10 table, and
//      prove's outcome for every scripted finding, read off the ledger
//   3. the scorer's mechanical rules
//   4. compare — the release gate
//   5. what `live` reads: a job row, an old pr.md, a job trace, a history bundle
//   6. a loop: two rounds of one PR, in order, on one repo
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { emitTrace } from "../src/adapters/trace.ts"
import { verdictsForBranch } from "../src/doors/ship.ts"
import {
  advanceLoop,
  aggregateOf,
  checkLoop,
  checkPool,
  cleanupTmp,
  compareResults,
  findLoopRef,
  git,
  hitsKey,
  jobRow,
  liveGuard,
  loadCases,
  loopsOf,
  materializeHistory,
  materializeLoop,
  nearestKey,
  normalizeFile,
  prBody,
  readRunDir,
  rehearse,
  resolvedOf,
  roundView,
  run,
  runLoop,
  scoreCase,
  scoreRunDir,
  tmp,
  timingOf,
  type Case,
  type CaseScore,
  type Finding,
  type KeyDefect,
  type Result,
  type Round,
} from "./review-bench/bench.ts"

process.env.AGENTIC_OS_HOME = mkdtempSync(join(tmpdir(), "aos-review-bench-"))
process.env.AGENTIC_OS_NOTIFY = "0"
test.after(() => {
  cleanupTmp()
  rmSync(process.env.AGENTIC_OS_HOME!, { recursive: true, force: true })
})

const BENCH = join(import.meta.dirname, "review-bench", "bench.mjs")
const cli = (...args: string[]) => spawnSync(process.execPath, [BENCH, ...args], { encoding: "utf8", timeout: 120_000 })

// ── 1. the pool ─────────────────────────────────────────────────────
test("the pool: twelve cases in the declared splits, and every seeded/control key proves what it claims", () => {
  const pool = loadCases()
  assert.deepEqual(pool.map((k) => k.id), [
    "c1-clean",
    "c2-twin",
    "c3-discount",
    "c4-docs",
    "c5-multi",
    "h1-ship-gate",
    "h2-prompted-stamp",
    "h3-review-gate",
    "l1-prompted-stamp",
    "m1-expiry",
    "m2-clean",
    "m2-freshness",
  ])
  const inSplit = (split: string) => pool.filter((k) => k.split === split).map((k) => k.id)
  assert.deepEqual(inSplit("dev"), ["c1-clean", "c2-twin", "c4-docs", "h1-ship-gate", "h3-review-gate", "m2-freshness"])
  assert.deepEqual(inSplit("holdout"), ["c3-discount", "c5-multi", "h2-prompted-stamp", "l1-prompted-stamp", "m1-expiry", "m2-clean"])
  const controls = (split: string) => pool.filter((k) => k.source === "control" && k.split === split).map((k) => k.id)
  assert.deepEqual(controls("dev"), ["c1-clean", "c4-docs"])
  assert.deepEqual(controls("holdout"), ["m2-clean"], "a release gate can measure false positives: the holdout has a control")
  const res = checkPool()
  assert.deepEqual(res.violations, [])
  assert.equal(res.keys, 8, "the four small keys and the four medium ones — the control, the history and the loop cases add none here")
  assert.ok(!res.rows.some((r) => r.kase.source === "loop"), "a loop needs bundles + npm ci: it is checked under --all, like a history case")
  assert.ok(res.rows.every((r) => r.hidden), "no key is readable inside its case repo")
})

// ── 2. the rehearsal ────────────────────────────────────────────────
const outcomesOf = (prog: string): Record<string, string> =>
  Object.fromEntries(
    readFileSync(join(prog, "data", "review", "ledger.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const r = JSON.parse(l) as { id: string; outcome: string }
        return [r.id, r.outcome]
      }),
  )

test("the rehearsal: the REAL chain on scripted minds (zero tokens) scores the §10 table", async (t) => {
  const ledgers = new Map<string, Record<string, string>>()
  const levies: string[] = [] // the orchestrator stub logs every call under the store it is handed
  const repos = new Map<string, string>() // each round's case repo, read off the program the door materialized
  const result = rehearse({
    peek: (kase, prog) => {
      void ledgers.set(kase.id, outcomesOf(prog))
      if (existsSync(join(dirname(prog), "home", "test-orchestrator-calls.log"))) levies.push(kase.id)
      const repo = /^REPO='(.*)'$/m.exec(readFileSync(join(prog, "data", "review", "config.sh"), "utf8"))
      if (repo) repos.set(kase.id, repo[1])
    },
  })
  const row = (id: string): CaseScore => {
    const c = result.cases.find((x) => x.id === id)
    assert.ok(c, `${id} was not rehearsed`)
    return c
  }
  const outcomes = (id: string) => ledgers.get(id) ?? {}
  assert.ok(result.cases.every((c) => c.wall_min === null), "a rehearsal carries no wall time — it is not the rail's speed")

  await t.test("c1-clean (control): a claim its own repro disproves never blocks", () => {
    const c = row("c1-clean")
    assert.equal(c.verdict, "accept")
    assert.ok(c.verdict_ok)
    assert.equal(c.blocked, 0)
    assert.equal(c.extra, 0)
    assert.equal(c.false_positives, 0)
    assert.equal(c.fix_items, 0)
    assert.ok(c.advisories >= 1)
    assert.equal(outcomes("c1-clean")["principles-1"], "refuted")
  })

  await t.test("c4-docs (control): the door's skip receipt, and nothing materialized", () => {
    const c = row("c4-docs")
    assert.equal(c.verdict, "skip")
    assert.ok(c.verdict_ok)
    assert.match(c.why ?? "", /^review: skip — docs-only diff/)
    assert.equal(c.blocked, 0)
    assert.equal(c.false_positives, 0)
  })

  await t.test("c2-twin: one bug found by two lenses is ONE hit and two dups — and ONE fix item", () => {
    const c = row("c2-twin")
    assert.equal(c.verdict, "reject")
    assert.equal(c.hits, 1)
    assert.equal(c.blocked, 3)
    assert.equal(c.dups, 2)
    assert.equal(c.fix_items, 1)
    assert.equal(c.extra, 0)
    assert.deepEqual(outcomes("c2-twin"), { "principles-1": "introduced", "tests-1": "introduced", "tests-2": "introduced", "momentum-1": "refuted" })
  })

  await t.test("c3-discount: a P1 with no repro is an advisory (bogus), never a block", () => {
    const c = row("c3-discount")
    assert.equal(c.verdict, "reject")
    assert.equal(c.hits, 1)
    assert.equal(c.blocked, 1)
    assert.equal(c.dups, 0)
    assert.equal(c.fix_items, 1)
    assert.equal(c.extra, 0)
    assert.deepEqual(outcomes("c3-discount"), { "tests-1": "introduced", "tests-2": "bogus" })
  })

  await t.test("c5-multi: one of two defects found is coverage 0.5, never 1", () => {
    const c = row("c5-multi")
    assert.equal(c.verdict, "reject")
    assert.equal(c.hits, 1)
    assert.equal(c.coverage, 0.5)
    assert.equal(c.blocked, 1)
    assert.equal(c.fix_items, 1)
    assert.deepEqual(outcomes("c5-multi"), { "principles-1": "introduced" })
  })

  await t.test("m2-freshness: two defects in two files, both found", () => {
    const c = row("m2-freshness")
    assert.equal(c.verdict, "reject")
    assert.equal(c.hits, 2)
    assert.equal(c.coverage, 1)
    assert.equal(c.dups, 0)
    assert.equal(c.fix_items, 2, "two defects in two files stay two items — the list merges one bug filed many times, never two bugs")
    // both keys fail on main too and the diff touches their files: the twin-path class
    assert.deepEqual(outcomes("m2-freshness"), { "principles-1": "incomplete-fix", "tests-1": "incomplete-fix" })
  })

  await t.test("m2-clean (the holdout's control): the same feature done right is accepted — nothing blocked", () => {
    const c = row("m2-clean")
    assert.equal(c.verdict, "accept")
    assert.ok(c.verdict_ok)
    assert.equal(c.blocked, 0)
    assert.equal(c.extra, 0)
    assert.equal(c.false_positives, 0)
    assert.equal(c.fix_items, 0)
    assert.ok(c.advisories >= 1)
    assert.deepEqual(outcomes("m2-clean"), { "principles-1": "refuted" })
  })

  await t.test("two cases on one repo each get their own build: the control's accept must not consume its twin's fixture", () => {
    const clean = repos.get("m2-clean")!
    const twin = repos.get("m2-freshness")!
    assert.ok(clean && twin)
    assert.notEqual(clean, twin)
    // the accept moved main onto a two-parent merge in the control's repo…
    assert.match(git(clean, "log", "-1", "--format=%s", "main"), /^pr-review: accept/)
    assert.equal(git(clean, "rev-list", "--parents", "-n", "1", "main").split(" ").length, 3)
    // …and left the twin's repo as built: main is the base, and pr is still ahead of it
    assert.equal(git(twin, "rev-parse", "main"), git(clean, "rev-parse", "main~1"))
    assert.equal(git(twin, "rev-parse", "main"), git(twin, "merge-base", "main", "pr"))
  })

  await t.test("PIN — a known hole in today's prove gate, NOT an approval: m1-expiry is ACCEPTED with both defects on board", () => {
    // The repro statically imports src/expiry.ts, a module the base does not
    // have. prove.sh cannot classify a BASE load error, calls it base-infra and
    // demotes it to advisory (templates/pr-review/hooks/prove.sh, the base-infra
    // arm) — so a defect that lives in a NEW file can never block.
    const c = row("m1-expiry")
    assert.equal(outcomes("m1-expiry")["tests-1"], "base-infra", "the repro must fail to LOAD on base for this pin to mean anything")
    assert.equal(c.verdict, "accept")
    assert.equal(c.verdict_ok, false, "the key says reject: the rail's accept is the miss")
    assert.equal(c.hits, 0)
    assert.equal(c.coverage, 0)
  })

  await t.test("h1-ship-gate (canned): eight findings, two windows — 2 hits, 6 dups, 0 extra — and TWO fix items where the fixer used to read eight", () => {
    const c = row("h1-ship-gate")
    assert.equal(c.verdict, "reject")
    assert.equal(c.hits, 2)
    assert.equal(c.blocked, 8)
    assert.equal(c.dups, 6)
    assert.equal(c.extra, 0)
    assert.equal(c.fix_items, 2)
  })

  await t.test("h2-prompted-stamp (canned): four findings, two windows — 2 hits, 2 dups, 2 fix items", () => {
    const c = row("h2-prompted-stamp")
    assert.equal(c.verdict, "reject")
    assert.equal(c.hits, 2)
    assert.equal(c.blocked, 4)
    assert.equal(c.dups, 2)
    assert.equal(c.extra, 0)
    assert.equal(c.fix_items, 2)
  })

  await t.test("l1-prompted-stamp (a loop, canned per round): round 1 found its one defect, the real fix resolved it, round 2 found the two the fix left behind", () => {
    const r1 = row("l1-prompted-stamp#r1")
    const r2 = row("l1-prompted-stamp#r2")
    assert.equal(r1.source, "loop")
    assert.equal(r1.verdict, "reject")
    assert.ok(r1.verdict_ok)
    assert.deepEqual([r1.key, r1.hits, r1.coverage, r1.blocked, r1.dups, r1.extra], [1, 1, 1, 1, 0, 0])
    assert.deepEqual([r2.verdict, r2.verdict_ok, r2.key, r2.hits, r2.coverage, r2.blocked, r2.dups], ["reject", true, 2, 2, 1, 4, 2])
    assert.deepEqual([r1.fix_items, r2.fix_items], [1, 2], "the loop's rows carry the fix list too: one finding is one item; round 2's four sit in two windows — it is h2's own verdict")
    assert.equal(r1.r1_resolved, true, "read off the bytes, never off the manifest: round 1's key test passes on round 2's head")
    assert.equal(r2.r1_resolved, true)
    assert.deepEqual(result.loops, [{ id: "l1-prompted-stamp", rounds_run: 2, accepted_at_round: null, round2_coverage: 1, round2_wall_min: null, r1_resolved: true }])
  })

  await t.test("h3-review-gate (canned, the stretch case): five findings, three keyed windows — one finding is unkeyed", () => {
    const c = row("h3-review-gate")
    assert.equal(c.verdict, "reject")
    assert.equal(c.hits, 3)
    assert.equal(c.blocked, 5)
    assert.equal(c.dups, 1)
    assert.equal(c.extra, 1, "questions-2 at src/doors/review.ts:73 — its trunk test is another PR's and passes on this head")
    // FOUR items, one per window (its case.toml: "5 blocked, 4 windows") — the unkeyed questions-2 is a root cause of its own
    assert.equal(c.fix_items, 4)
  })

  await t.test("the lane aggregate over the whole rehearsal", () => {
    const a = result.aggregate
    assert.equal(a.n, 13, "eleven cases; the loop scores one row per round")
    assert.equal(a.coverage, 15 / 18, "Σhits 15 over Σkey 18 — the control adds no key; the loop adds a round of 1 and a round of 2")
    assert.equal(a.verdict_accuracy, 12 / 13, "only the PIN's accept disagrees with its key")
    assert.equal(a.false_positives, 0, "summed over three controls now: c1-clean, c4-docs, m2-clean")
    assert.equal(a.dup_ratio, 13 / 15, "Σdups 13 over Σhits 15 — round 2 alone adds two dups")
    assert.equal(a.fix_items_total, 16, "29 blocked findings reach the fixer as 16 items: c2 3→1 · c3 1→1 · c5 1→1 · m2 2→2 · h1 8→2 · h2 4→2 · h3 5→4 · l1 r1 1→1 · l1 r2 4→2")
    assert.equal(a.unkeyed, 1)
    assert.equal(a.advisory_mean, 5, "advisories are averaged over the twelve rounds that produced a verdict")
    assert.equal(a.wall_p50, null)
    assert.equal(a.under_10_share, null)
    assert.equal(a.loop_round2_coverage, 1, "the loop's own measure: round 2 alone")
    assert.equal(a.loop_round2_wall_p50, null, "a rehearsal carries no wall time")
    const rounds = result.cases.filter((c) => c.source !== "history" && c.source !== "loop" && ["accept", "reject"].includes(c.verdict))
    assert.equal(rounds.length, 7, "seven rounds ran the real chain; three were canned; two were a canned loop; one skipped at the door")
    assert.ok(rounds.every((c) => (c.roster ?? []).join() === "principles,tests,momentum"), "every real round ran the template's three lenses")
    assert.equal(result.model, "scripted (zero tokens)")
  })

  await t.test("and it levies nothing: the orchestrator stub was never invoked — no job, no tokens", () => {
    assert.deepEqual(levies, [], "a materialize-only drive must never reach an orchestrator")
    assert.ok(result.cases.every((c) => c.jid === undefined && c.tok_in === null && c.tok_out === null))
  })
})

// ── 3. the scorer's mechanical rules ────────────────────────────────
const defect = (id: string, file: string, line: number): KeyDefect => ({ id, file, line, severity: "P1", claim: "claim", test: `key/${id}.test.ts`, reference: "base" })
const finding = (file: string, line_start: number, id = "f"): Finding => ({ id, location: { file, line_start } })
const fakeCase = (over: Partial<Case> = {}): Case => ({ id: "x", title: "x", size: "small", source: "seeded", split: "dev", expect: "reject", key: [], dir: "", ...over })
const sc = (over: Partial<CaseScore> = {}): CaseScore => ({
  id: "x",
  size: "small",
  source: "seeded",
  split: "dev",
  expect: "reject",
  verdict: "reject",
  verdict_ok: true,
  key: 0,
  hits: 0,
  coverage: null,
  blocked: 0,
  dups: 0,
  fix_items: 0,
  extra: 0,
  false_positives: null,
  advisories: 0,
  wall_min: null,
  lens_min: {},
  tok_in: null,
  tok_out: null,
  under_10: null,
  ...over,
})

test("scorer: a miss is coverage 0 — and still a correct 'reject' (the verdict and the coverage are separate facts)", () => {
  const kase = fakeCase({ key: [defect("d1", "src/a.ts", 10), defect("d2", "src/b.ts", 20)] })
  const c = scoreCase(kase, { verdict: "reject", blocked: [], advisory: [] })
  assert.equal(c.hits, 0)
  assert.equal(c.coverage, 0)
  assert.equal(c.verdict, "reject")
  assert.ok(c.verdict_ok)
  assert.equal(scoreCase(kase, null, undefined, { verdict: "none" }).verdict, "none")
  assert.equal(scoreCase(kase, null, undefined, { verdict: "none" }).verdict_ok, false)
  for (const word of ["refused", "skip"] as const) assert.equal(scoreCase(kase, null, undefined, { verdict: word }).verdict_ok, false)
})

test("scorer: the 40-line window — 40 away hits, 41 away does not", () => {
  const k = defect("d1", "src/stop.ts", 100)
  assert.ok(hitsKey(finding("src/stop.ts", 140), k))
  assert.ok(hitsKey(finding("src/stop.ts", 60), k))
  assert.ok(!hitsKey(finding("src/stop.ts", 141), k), "41 lines below the key")
  assert.ok(!hitsKey(finding("src/stop.ts", 59), k), "41 lines above the key")
  assert.ok(!hitsKey(finding("src/drain.ts", 100), k), "another file on the same line is another root cause")
})

test("scorer: one file — by full path, normalized, or by basename; never an empty location", () => {
  assert.equal(normalizeFile("./src/./doors/review.ts"), "src/doors/review.ts")
  assert.ok(hitsKey(finding("./src/doors/./review.ts", 73), defect("d1", "src/doors/review.ts", 73)))
  assert.ok(hitsKey(finding("doors/review.ts", 73), defect("d1", "src/doors/review.ts", 73)), "a reviewer's short path falls back to the basename")
  assert.ok(!hitsKey(finding("", 73), defect("d1", "src/doors/review.ts", 73)))
})

test("scorer: one finding satisfies at most ONE key — two defects 30 lines apart are two root causes", () => {
  const keys = [defect("d1", "src/a.ts", 100), defect("d2", "src/a.ts", 130)]
  const kase = fakeCase({ key: keys })
  const shape = (blocked: Finding[]) => {
    const c = scoreCase(kase, { verdict: "reject", blocked, advisory: [] })
    return [c.hits, c.coverage, c.dups, c.extra]
  }
  // before this rule ONE finding scored coverage 2/2 here: it sat inside both windows
  assert.deepEqual(shape([finding("src/a.ts", 110)]), [1, 0.5, 0, 0], "one finding between the keys belongs to the nearer one only")
  assert.deepEqual(shape([finding("src/a.ts", 110), finding("src/a.ts", 120)]), [2, 1, 0, 0])
  assert.deepEqual([nearestKey(finding("src/a.ts", 115), keys), nearestKey(finding("src/a.ts", 100), keys), nearestKey(finding("src/a.ts", 130), keys)], [0, 0, 1], "a tie goes to the first key in order")
  // a matching finding on an already-hit key is a dup, never extra — whatever order the lens filed them in
  const counts = (blocked: Finding[]) => shape(blocked).filter((_, i) => i !== 1)
  assert.deepEqual(counts([finding("src/a.ts", 105), finding("src/a.ts", 110)]), [1, 1, 0])
  assert.deepEqual(counts([finding("src/a.ts", 110), finding("src/a.ts", 105)]), [1, 1, 0])
  assert.deepEqual(counts([finding("src/a.ts", 115), finding("src/a.ts", 125)]), [2, 0, 0])
  assert.deepEqual(counts([finding("src/a.ts", 110), finding("src/z.ts", 3)]), [1, 0, 1], "a finding matching no key is extra")
})

test("scorer: dups, extra and the control's false positive", () => {
  const kase = fakeCase({ key: [defect("d1", "src/a.ts", 10)] })
  const three = scoreCase(kase, { verdict: "reject", blocked: [finding("src/a.ts", 12, "p-1"), finding("src/a.ts", 30, "t-1"), finding("src/a.ts", 11, "m-1")], advisory: [] })
  assert.equal(three.hits, 1)
  assert.equal(three.blocked, 3)
  assert.equal(three.dups, 2)
  assert.equal(three.extra, 0)
  const offKey = scoreCase(kase, { verdict: "reject", blocked: [finding("src/a.ts", 12), finding("src/z.ts", 900)], advisory: [{ id: "x-1" }] })
  assert.equal(offKey.extra, 1)
  assert.equal(offKey.dups, 0)
  assert.equal(offKey.false_positives, null, "a seeded case does not measure false positives")
  const control = scoreCase(fakeCase({ source: "control" }), { verdict: "reject", blocked: [finding("src/z.ts", 1)], advisory: [] })
  assert.equal(control.false_positives, 1)
  assert.equal(offKey.advisories, 1)
})

test("aggregate: Σhits/Σkey, the control sum, dup ratio, nearest-rank walls, under-10 share", () => {
  const a = aggregateOf([
    sc({ key: 2, hits: 1, coverage: 0.5, dups: 2, fix_items: 3, wall_min: 9.5, under_10: true, tok_in: 100, tok_out: 10, advisories: 4 }),
    sc({ key: 2, hits: 2, coverage: 1, dups: 1, fix_items: 1, wall_min: 30, under_10: false, tok_in: 300, tok_out: 20 }),
    sc({ source: "control", extra: 3, verdict: "skip", verdict_ok: false, advisories: 0 }),
    sc({ source: "history", extra: 2 }),
  ])
  assert.equal(a.n, 4)
  assert.equal(a.coverage, 3 / 4)
  assert.equal(a.verdict_accuracy, 0.75)
  assert.equal(a.false_positives, 3)
  assert.equal(a.dup_ratio, 3 / 3)
  assert.equal(a.fix_items_total, 4)
  assert.equal(a.unkeyed, 2)
  assert.equal(a.advisory_mean, 4 / 3, "per round that produced a verdict — the skip is not averaged in")
  assert.deepEqual([a.wall_p50, a.wall_p90, a.wall_max], [9.5, 30, 30])
  assert.equal(a.under_10_share, 0.5)
  assert.equal(a.tok_in, 400)
  const bare = aggregateOf([sc({ key: 2, hits: 0, coverage: 0 })])
  assert.equal(bare.coverage, 0)
  assert.equal(bare.false_positives, null, "no control case in the lane: not measured, never a vacuous zero")
  assert.equal(bare.dup_ratio, null, "no hits: no ratio")
  assert.equal(bare.under_10_share, null)
  assert.deepEqual(aggregateOf([]), { coverage: null, verdict_accuracy: null, false_positives: null, dup_ratio: null, fix_items_total: 0, unkeyed: 0, advisory_mean: null, wall_p50: null, wall_p90: null, wall_max: null, under_10_share: null, tok_in: null, tok_out: null, loop_round2_coverage: null, loop_round2_wall_p50: null, n: 0 })
})

test("a loop scores one row per round, and the lane reads round 2 alone", () => {
  const kase = loadCases().find((k) => k.id === "l1-prompted-stamp")!
  const [r1, r2] = kase.loop!.rounds
  assert.deepEqual(
    [r1, r2].map((r) => [roundView(kase, r).id, roundView(kase, r).expect, roundView(kase, r).key.length]),
    [["l1-prompted-stamp#r1", "reject", 1], ["l1-prompted-stamp#r2", "reject", 2]],
  )
  assert.equal(kase.key.length, 3, "the case's own key is every round's, flattened")
  assert.equal(roundView(kase, { ...r2, key: [] }).expect, "accept", "a round with no key expects accept")
  // round 1's row is scored on round 1's key only: round 2's finding is extra there, and never a hit
  const onR1 = scoreCase(roundView(kase, r1), { verdict: "reject", blocked: [finding("src/engines/lab.ts", 251)], advisory: [] })
  assert.deepEqual([onR1.id, onR1.key, onR1.hits, onR1.coverage, onR1.extra], ["l1-prompted-stamp#r1", 1, 0, 0, 1])
  const onR2 = scoreCase(roundView(kase, r2), { verdict: "reject", blocked: [finding("src/engines/coworker-run.ts", 239, "m"), finding("src/engines/coworker-run.ts", 240, "q"), finding("src/engines/lab.ts", 251)], advisory: [] })
  assert.deepEqual([onR2.id, onR2.key, onR2.hits, onR2.dups, onR2.extra, onR2.verdict_ok], ["l1-prompted-stamp#r2", 2, 2, 1, 0, true])
  const withLoop = aggregateOf([sc({ id: "a", key: 2, hits: 1, coverage: 0.5 }), onR1, onR2])
  assert.equal(withLoop.loop_round2_coverage, 1)
  assert.equal(withLoop.loop_round2_wall_p50, null, "no wall time on the round-2 row: not measured")
  assert.equal(withLoop.coverage, 3 / 5, "the lane's own coverage still counts every review pass")
  assert.equal(aggregateOf([sc({ id: "a" }), onR1]).loop_round2_coverage, null, "a lane whose loop never reached round 2 did not measure it")
  const timed = aggregateOf([onR1, onR2, sc({ id: "l2-x#r2", source: "loop", key: 2, hits: 1, coverage: 0.5, wall_min: 4, under_10: true })])
  assert.deepEqual([timed.loop_round2_coverage, timed.loop_round2_wall_p50], [3 / 4, 4])
  // per loop, off its rows
  assert.deepEqual(loopsOf([onR1, onR2]), [{ id: "l1-prompted-stamp", rounds_run: 2, accepted_at_round: null, round2_coverage: 1, round2_wall_min: null, r1_resolved: null }])
  const accepted = { ...onR1, verdict: "accept" as const, verdict_ok: false }
  assert.deepEqual(loopsOf([accepted]), [{ id: "l1-prompted-stamp", rounds_run: 1, accepted_at_round: 1, round2_coverage: null, round2_wall_min: null, r1_resolved: null }])
  assert.deepEqual(loopsOf([sc({ id: "c1-clean" })]), [], "no loop rows, no loop")
  // a loop key is replayed history too: its extra is unkeyed, never a false positive
  assert.deepEqual([aggregateOf([onR1]).unkeyed, onR1.false_positives], [1, null])
})

// ── 4. compare: the release gate ────────────────────────────────────
const POOL = "p".repeat(64)
const result = (cases: CaseScore[], over: Partial<Result> = {}): Result => ({
  lane: "lane",
  split: "holdout",
  pool_hash: POOL,
  model: null,
  whl_commit: "0".repeat(40),
  whl_dirty: false,
  started_at: "",
  cases,
  ...over,
  aggregate: aggregateOf(cases),
})
const before = () => [sc({ id: "a", key: 2, hits: 1, coverage: 0.5, dups: 2, fix_items: 5, wall_min: 20, under_10: false }), sc({ id: "b", fix_items: 3, wall_min: 12, under_10: false })]
const better = () => [sc({ id: "a", key: 2, hits: 2, coverage: 1, dups: 0, fix_items: 2, wall_min: 9, under_10: true }), sc({ id: "b", fix_items: 0, wall_min: 8, under_10: true })]
const noTime = () => [sc({ id: "a", key: 2, hits: 1, coverage: 0.5 }), sc({ id: "b" })]

test("compare: PASS when nothing gated regressed, with the watch columns beside", () => {
  const c = compareResults(result(before()), result(better(), { lane: "after" }))
  assert.equal(c.exit, 0)
  assert.equal(c.verdict, "PASS")
  const out = c.lines.join("\n")
  assert.match(out, /^coverage\s+0\.500\s+1\.000\s+PASS \+0\.500$/m)
  assert.match(out, /^verdict_accuracy\s+1\.000\s+1\.000\s+PASS =$/m, "a gated column now")
  assert.match(out, /^under_10_share\s+0\.000\s+1\.000\s+PASS \+1\.000$/m)
  assert.match(out, /^dups\s+2\s+0\s+watch$/m)
  assert.match(out, /^fix_items_total\s+8\s+2\s+watch$/m, "the lever's column: a count, watched — never a gate")
  assert.match(out, /wall_p90\s+20\.000\s+9\.000\s+watch/)
  assert.match(out, /PASS — coverage, verdict accuracy, false positives, the under-10 share and the loop's round-2 coverage did not regress$/m)
  const same = compareResults(result(before()), result(before()))
  assert.equal(same.exit, 0)
  assert.match(same.lines.join("\n"), /PASS =/)
  // a longer fix list alone never fails the gate — it is watched, not gated
  const noisyPlan = compareResults(result(better()), result(better().map((c) => ({ ...c, fix_items: c.fix_items + 9 }))))
  assert.equal(noisyPlan.exit, 0)
  assert.match(noisyPlan.lines.join("\n"), /^fix_items_total\s+2\s+20\s+watch$/m)
})

test("compare: the PASS sentence is drawn from the gated list — it names every column the table gates, however many there are", () => {
  const lines = compareResults(result(before()), result(before())).lines
  const sentence = lines.find((l) => l.startsWith("PASS — "))!
  const gated: string[] = []
  for (const l of lines.slice(1)) {
    if (/\s+(watch|info)$/.test(l)) break
    gated.push(l.trim().split(/\s+/)[0]!)
  }
  assert.deepEqual(gated, ["coverage", "verdict_accuracy", "false_positives", "under_10_share", "loop_round2_coverage"], "the gated block, read off the printout")
  const named = sentence.slice("PASS — ".length, -" did not regress".length).split(/, | and /)
  assert.equal(named.length, gated.length, `the table gates ${gated.length} column(s) — ${gated.join(", ")} — and the sentence names ${named.length}: ${named.join(" / ")}`)
  assert.equal(sentence, "PASS — coverage, verdict accuracy, false positives, the under-10 share and the loop's round-2 coverage did not regress")
})

test("compare: a rail that can no longer merge a clean PR REGRESSES — verdict accuracy is gated, with or without false positives", () => {
  // the hole: the clean control ends `refused` or `none`, so nothing is
  // blocked, false_positives stays 0 — and an un-gated verdict accuracy let
  // that lane PASS
  const clean = () => [sc({ id: "c1-clean", source: "control", expect: "accept", verdict: "accept", verdict_ok: true, wall_min: 20, under_10: false })]
  for (const word of ["refused", "none", "reject"] as const) {
    const broken = [sc({ id: "c1-clean", source: "control", expect: "accept", verdict: word, verdict_ok: false, wall_min: 20, under_10: false })]
    const c = compareResults(result(clean()), result(broken))
    assert.equal(c.exit, 1, `${word}: must REGRESS`)
    assert.equal(c.verdict, "REGRESS")
    assert.match(c.lines.join("\n"), /^verdict_accuracy\s+1\.000\s+0\.000\s+REGRESS$/m)
    if (word !== "reject") assert.match(c.lines.join("\n"), /^false_positives\s+0\.000\s+0\.000\s+PASS =$/m, "false positives cannot see this failure")
  }
  const healed = [clean()[0], sc({ id: "x", verdict: "refused", verdict_ok: false })]
  const improved = compareResults(result(healed), result([clean()[0], sc({ id: "x", verdict: "accept", verdict_ok: true })]))
  assert.equal(improved.exit, 0)
  assert.match(improved.lines.join("\n"), /^verdict_accuracy\s+0\.500\s+1\.000\s+PASS \+0\.500$/m)
})

test("compare: REGRESS on each gated column, exit 1", () => {
  const fall = compareResults(result(better()), result(before()))
  assert.equal(fall.exit, 1)
  assert.equal(fall.verdict, "REGRESS")
  assert.match(fall.lines.join("\n"), /^coverage\s+1\.000\s+0\.500\s+REGRESS$/m)
  const fp = compareResults(result([sc({ id: "c", source: "control" })]), result([sc({ id: "c", source: "control", extra: 2 })]))
  assert.equal(fp.exit, 1)
  assert.match(fp.lines.join("\n"), /^false_positives\s+0\.000\s+2\.000\s+REGRESS$/m)
  const slower = compareResults(result(better()), result([sc({ id: "a", key: 2, hits: 2, coverage: 1, wall_min: 40 }), sc({ id: "b", wall_min: 40 })]))
  assert.equal(slower.exit, 1)
  assert.match(slower.lines.join("\n"), /^under_10_share\s+1\.000\s+0\.000\s+REGRESS$/m)
})

test("compare: refuses a different pool, split or case set (exit 2)", () => {
  const refuse = (b: Result) => compareResults(result(before()), b)
  const otherPool = refuse(result(before(), { pool_hash: "q".repeat(64) }))
  assert.equal(otherPool.exit, 2)
  assert.match(otherPool.lines[0], /pool changed between the runs/)
  const otherSplit = refuse(result(before(), { split: "dev" }))
  assert.equal(otherSplit.exit, 2)
  assert.match(otherSplit.lines[0], /different splits/)
  const otherCases = refuse(result([...before(), sc({ id: "c" })]))
  assert.equal(otherCases.exit, 2)
  assert.match(otherCases.lines[0], /different case sets/)
})

test("compare: --release wants the holdout split, and a dev compare says so", () => {
  const dev = () => result(before(), { split: "dev" })
  const release = compareResults(dev(), dev(), { release: true })
  assert.equal(release.exit, 2)
  assert.deepEqual(release.lines, ["not a release gate: dev split"])
  const open = compareResults(dev(), dev())
  assert.equal(open.exit, 0)
  assert.match(open.lines.join("\n"), /DEV SPLIT — a release needs the same result on holdout$/m)
  assert.doesNotMatch(compareResults(result(before()), result(before(), { split: "holdout" }), { release: true }).lines.join("\n"), /DEV SPLIT/)
})

test("compare: a gated column nobody measured is n/a and does not block (a rehearsal carries no wall time)", () => {
  const c = compareResults(result(noTime()), result(noTime(), { hits: 2 }))
  assert.equal(c.exit, 0)
  assert.match(c.lines.join("\n"), /^under_10_share\s+n\/a\s+n\/a\s+n\/a$/m)
  assert.match(c.lines.join("\n"), /n\/a on a gated column/)
})

test("compare: the loop's round-2 coverage is gated — a round 2 that catches less REGRESSES; an unmeasured side reads n/a, never a vacuous pass", () => {
  const round2 = (hits: number, wall: number | null = null): CaseScore => sc({ id: "l1-prompted-stamp#r2", source: "loop", key: 2, hits, coverage: hits / 2, wall_min: wall, under_10: wall === null ? null : wall < 10 })
  const others = (): CaseScore[] => [sc({ id: "a", key: 2, hits: 1, coverage: 0.5 }), sc({ id: "l1-prompted-stamp#r1", source: "loop", key: 1, hits: 1, coverage: 1 })]
  const kept = compareResults(result([...others(), round2(2, 30)]), result([...others(), round2(2, 9)]))
  assert.equal(kept.exit, 0)
  assert.match(kept.lines.join("\n"), /^loop_round2_coverage\s+1\.000\s+1\.000\s+PASS =$/m)
  assert.match(kept.lines.join("\n"), /^loop_round2_wall_p50\s+30\.000\s+9\.000\s+watch$/m, "round 2's time is watched, not gated")
  const drop = compareResults(result([...others(), round2(2, 30)]), result([...others(), round2(1, 9)]))
  assert.equal(drop.exit, 1)
  assert.equal(drop.verdict, "REGRESS")
  assert.match(drop.lines.join("\n"), /^loop_round2_coverage\s+1\.000\s+0\.500\s+REGRESS$/m)
  // a loop that accepted at round 1 scored a different case set: refused like any two lanes that did not score the same rounds
  const unmeasured = compareResults(result(others()), result([...others(), round2(2, 9)]))
  assert.equal(unmeasured.exit, 2)
  assert.match(unmeasured.lines[0], /different case sets/)
  // no loop round 2 on EITHER side (a dev lane, a case subset): the gated column is n/a on both and does not block
  const none = compareResults(result(others()), result(others()))
  assert.equal(none.exit, 0)
  assert.match(none.lines.join("\n"), /^loop_round2_coverage\s+n\/a\s+n\/a\s+n\/a$/m)
  assert.match(none.lines.join("\n"), /n\/a on a gated column/)
  // a result the pre-loop bench wrote: the columns are absent, not null
  const older = JSON.parse(JSON.stringify(result([...others(), round2(2)]))) as { aggregate: Record<string, unknown> }
  delete older.aggregate.loop_round2_coverage
  delete older.aggregate.loop_round2_wall_p50
  const both = compareResults(older as Result, older as Result)
  assert.equal(both.exit, 0)
  assert.match(both.lines.join("\n"), /^loop_round2_coverage\s+n\/a\s+n\/a\s+n\/a$/m)
  assert.match(both.lines.join("\n"), /^loop_round2_wall_p50\s+n\/a\s+n\/a\s+watch$/m)
  assert.doesNotMatch(both.lines.join("\n"), /^loop_.*PASS/m, "n/a is never printed as a pass")
})

test("the CLI: cases lists the pool, compare on two synthetic files behaves, score re-scores a run dir", () => {
  const dir = tmp("whl-bench-cli-")
  const listed = cli("cases")
  assert.equal(listed.status, 0, listed.stderr)
  for (const kase of loadCases()) assert.match(listed.stdout, new RegExp(`^${kase.id}\\s`, "m"))
  assert.match(listed.stdout, /^l1-prompted-stamp\s+medium\s+loop\s+holdout\s+r1 reject r2 reject\s+3$/m, "a loop lists each round's expected verdict")

  const file = (name: string, cases: CaseScore[], split: "dev" | "holdout" = "holdout") => {
    const p = join(dir, name)
    writeFileSync(p, JSON.stringify(result(cases, { split })))
    return p
  }
  const a = file("a.json", before())
  const b = file("b.json", better())
  const pass = cli("compare", a, b)
  assert.equal(pass.status, 0, pass.stderr)
  assert.match(pass.stdout, /^PASS — coverage, verdict accuracy, false positives/m)
  assert.equal(cli("compare", b, a).status, 1)
  const dev = (name: string) => {
    const p = join(dir, name)
    writeFileSync(p, JSON.stringify(result(before(), { split: "dev" })))
    return p
  }
  const release = cli("compare", dev("dev-a.json"), dev("dev-b.json"), "--release")
  assert.equal(release.status, 2)
  assert.equal(release.stdout.trim(), "not a release gate: dev split")
  assert.match(cli("compare", dev("dev-a.json"), dev("dev-b.json")).stdout, /DEV SPLIT — a release needs the same result on holdout/)
  assert.equal(cli("compare", a, file("split.json", better(), "dev")).status, 2, "a holdout lane against a dev lane is refused")
  const other = join(dir, "other.json")
  writeFileSync(other, JSON.stringify(result(better(), { pool_hash: "q".repeat(64) })))
  assert.equal(cli("compare", a, other).status, 2, "another pool hash is refused")
  assert.match(cli("compare", a, other).stdout, /pool changed between the runs/)

  // a finished run dir: prove's verdict, merge's outcome marker, the job trace
  const home = process.env.AGENTIC_OS_HOME!
  const runDir = join(home, "sessions", "s-cli", "jobs", "j-cli", "run")
  mkdirSync(join(runDir, "data", "review"), { recursive: true })
  writeFileSync(join(runDir, "data", "review", "verdict.json"), JSON.stringify({ verdict: "accept", blocked: [], advisory: [] }))
  const scored = cli("score", runDir, "--case", "c1-clean")
  assert.equal(scored.status, 0, scored.stderr)
  assert.match(scored.stdout, /^c1-clean\s+accept\s+yes\s+0\s+0/m)
})

// ── 5. what `live` reads — pinned without ever calling it ──────────
test("live's safety rail: it refuses to start under the rehearsal's guards", () => {
  assert.doesNotThrow(() => liveGuard({}))
  assert.throws(() => liveGuard({ AGENTIC_OS_ORCHESTRATOR: "/stub.mjs" }), /live: unset AGENTIC_OS_ORCHESTRATOR .* REAL pr-review jobs/)
  assert.throws(() => liveGuard({ AGENTIC_OS_HOME: "/tmp/sandbox" }), /live: unset AGENTIC_OS_HOME/)
})

test("live: the `whl jobs` row is read the way the drill reads it", () => {
  const out = ["job      state    stood up by           units    panes   tok              outcome                     dir", "j-abc123  running  fan-out by cli       u 0d/0f  p 0/3   tok -            in flight                   /store/s-1/jobs/j-abc123/run", "j-def4567 retired  fan-out by cli       u 7d/1f  p 3/3   tok 1k/2k×3        receipt 0 left, 7 done        /store/s-2/jobs/j-def4567/run"].join("\n")
  assert.deepEqual(jobRow(out, "j-abc123"), { state: "running", dir: "/store/s-1/jobs/j-abc123/run" })
  assert.equal(jobRow(out, "j-def4567")?.state, "retired")
  assert.equal(jobRow(out, "j-nope"), null)
  assert.equal(jobRow(out, ""), null)
})

test("live: an old run's pr.md rides as the author's body only — intake.sh rebuilds the header", () => {
  const header = "# a title\n\nBASE b  <-  HEAD h\n\n- src/a.ts\n- src/b.ts\n"
  assert.equal(prBody(`${header}`), null, "these runs carried no body: the door regenerates the header byte for byte")
  assert.equal(prBody(`${header}\nThe claims, in the author's words.\n- not a file list item\n`), "The claims, in the author's words.\n- not a file list item")
  assert.equal(prBody("just a body\n"), "just a body")
  for (const id of ["h1-ship-gate", "h2-prompted-stamp", "h3-review-gate", "l1-prompted-stamp"]) {
    const kase = loadCases().find((k) => k.id === id)!
    assert.equal(prBody(readFileSync(join(kase.dir, "pr.md"), "utf8")), null, `${id}: header only`)
    assert.equal(readFileSync(join(kase.dir, "pr.md"), "utf8").split("\n")[0], `# ${kase.title}`, `${id}: the manifest's title is the old run's own`)
  }
})

test("live: a round's time and tokens come off the job's own trace", () => {
  const home = process.env.AGENTIC_OS_HOME!
  const t0 = Date.parse("2026-11-20T10:00:00Z")
  const at = (min: number) => new Date(t0 + min * 60_000).toISOString()
  const ev = (min: number, e: Record<string, unknown>) => emitTrace("s-bench", { ts: at(min), jid: "j-bench", actor: "test", ...e })
  ev(0, { kind: "job.born", task: "pr-review" })
  ev(1, { kind: "pane.born", unit: "w-principles" })
  ev(2, { kind: "pane.born", unit: "w-tests" })
  ev(10, { kind: "unit.finished", unit: "principles", pass: true })
  ev(12, { kind: "unit.finished", unit: "tests", pass: true })
  ev(11, { kind: "unit.tokens", unit: "principles", input: 1000, output: 100 })
  ev(20, { kind: "unit.finished", unit: "principles", pass: true }) // a retry settles again: the LAST finish is the lens's end
  ev(20, { kind: "unit.tokens", unit: "principles", input: 3000, output: 250 }) // cumulative since 0: the last row per unit wins
  ev(12, { kind: "unit.tokens", unit: "tests", input: 500, output: 50 })
  ev(25, { kind: "job.retired", receipt: { status: "failed" } })
  const runDir = join(home, "sessions", "s-bench", "jobs", "j-bench", "run")
  mkdirSync(join(runDir, "data", "review"), { recursive: true })
  writeFileSync(join(runDir, "data", "review", "lenses.txt"), "principles\ntests\nmomentum\n")
  const timing = timingOf(runDir)
  assert.equal(timing.wall_min, 25)
  assert.deepEqual(timing.lens_min, { principles: 19, tests: 10, momentum: null }, "a lens that was never born has no minutes")
  assert.equal(timing.tok_in, 3500)
  assert.equal(timing.tok_out, 300)
  assert.deepEqual(timingOf(join(home, "nowhere")), { wall_min: null, lens_min: {}, tok_in: null, tok_out: null })

  // the commission ends with the MERGE: a merge stage that refused overrides prove's word
  writeFileSync(join(runDir, "data", "review", "verdict.json"), JSON.stringify({ verdict: "accept", blocked: [], advisory: [{ id: "x-1" }] }))
  const kase = loadCases().find((k) => k.id === "c1-clean")!
  assert.equal(scoreRunDir(kase, runDir).verdict, "accept", "no outcome marker yet: prove's verdict stands")
  writeFileSync(join(runDir, "data", "review", "merge.json"), '{"outcome":"accept","head":"h"}\n{"outcome":"refused","head":"h"}\n')
  const refused = scoreRunDir(kase, runDir)
  assert.equal(refused.verdict, "refused")
  assert.equal(refused.verdict_ok, false)
  assert.equal(refused.under_10, false)
  assert.equal(refused.wall_min, 25)
  assert.equal(refused.advisories, 1)
  assert.equal(readRunDir(runDir).outcome, "refused", "the LAST marker wins")
})

test("fix_items: the round's own fix plan when it carries the verdict exactly, else the rail's rule over blocked", () => {
  const home = process.env.AGENTIC_OS_HOME!
  const runDir = join(home, "sessions", "s-plan", "jobs", "j-plan", "run")
  mkdirSync(join(runDir, "data", "review"), { recursive: true })
  const kase = loadCases().find((k) => k.id === "c2-twin")!
  // one bug filed three times, three spellings of one file: ONE item under the rail's rule
  const blocked = [finding("src/stop.ts", 3, "principles-1"), finding("./src/stop.ts", 12, "tests-1"), { id: "tests-2", location: { file: "src/x/../stop.ts", line_start: 9 } }]
  writeFileSync(join(runDir, "data", "review", "verdict.json"), JSON.stringify({ verdict: "reject", blocked, advisory: [] }))
  // no plan (a round from before the fix list, or one divide never reached): the rule, never a re-spelling
  assert.equal(scoreRunDir(kase, runDir).fix_items, 1)
  // a plan is the measure when it carries this verdict's findings exactly — its length wins over the rule
  const plan = join(runDir, "data", "review", "fix-plan.json")
  writeFileSync(plan, JSON.stringify([{ item: "F1", findings: ["principles-1"] }, { item: "F2", findings: ["tests-1", "tests-2"] }]))
  assert.equal(scoreRunDir(kase, runDir).fix_items, 2)
  // a plan another round left behind, or an unreadable one, does not speak for this round
  for (const stale of [JSON.stringify([{ item: "F1", findings: ["momentum-1"] }]), "not json"]) {
    writeFileSync(plan, stale)
    assert.equal(scoreRunDir(kase, runDir).fix_items, 1)
  }
  // two defects in two files are two items; a verdict-less round has none
  writeFileSync(join(runDir, "data", "review", "verdict.json"), JSON.stringify({ verdict: "reject", blocked: [finding("src/a.ts", 3, "a-1"), finding("src/b.ts", 900, "b-1")], advisory: [] }))
  assert.equal(scoreRunDir(kase, runDir).fix_items, 2)
  assert.equal(scoreRunDir(kase, join(home, "nowhere")).fix_items, 0)
})

test("history isolation: the reviewers' clone holds the head's ancestry and not the fix", () => {
  const work = tmp("whl-bench-iso-")
  const src = join(work, "src")
  mkdirSync(join(src, "src"), { recursive: true })
  git(src, "init", "-q", "-b", "master", ".")
  git(src, "config", "user.email", "t@t.local")
  git(src, "config", "user.name", "t")
  const commit = (file: string, text: string, msg: string) => {
    writeFileSync(join(src, file), text)
    git(src, "add", "-A")
    git(src, "commit", "-qm", msg)
    return git(src, "rev-parse", "HEAD")
  }
  const base = commit("src/a.ts", "base\n", "base")
  git(src, "checkout", "-qb", "pr")
  const head = commit("src/b.ts", "the PR under review\n", "pr")
  git(src, "checkout", "-q", "master")
  const fix = commit("src/c.ts", "the fix nobody may read\n", "fix")

  const kase = fakeCase({ source: "history", history: { base_sha: base, head_sha: head, ref_sha: fix } })
  const { repo, base: baseBranch, head: headBranch } = materializeHistory(kase, join(work, "clone"), src)
  assert.equal(git(repo, "rev-parse", headBranch), head)
  assert.equal(git(repo, "rev-parse", baseBranch), base)
  assert.equal(git(repo, "branch", "--show-current"), "pr")
  assert.equal(git(repo, "rev-list", "--count", "--all"), "2", "base and head — nothing later")
  assert.throws(() => git(repo, "cat-file", "-e", `${fix}^{commit}`), /→ 128/, "the fix is not in the reviewers' world")
  assert.equal(git(repo, "remote"), "", "nothing to fetch from")
})

// ── 6. a loop: two rounds of one PR, in order, on one repo ──────────
const WHL = join(import.meta.dirname, "..", "bin", "whl")
// a tiny PR with a real loop in it: round 1 breaks a; the fix repairs a and breaks b — the twin path it left behind; the reference repairs both
function loopSource(work: string, fixA = true) {
  const src = join(work, "src")
  mkdirSync(src, { recursive: true })
  git(src, "init", "-q", "-b", "master", ".")
  git(src, "config", "user.email", "t@t.local")
  git(src, "config", "user.name", "t")
  const commit = (files: Record<string, string>, msg: string) => {
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(dirname(join(src, f)), { recursive: true })
      writeFileSync(join(src, f), text)
    }
    git(src, "add", "-A")
    git(src, "commit", "-qm", msg)
    return git(src, "rev-parse", "HEAD")
  }
  const base = commit({ "src/a.ts": "clean\n", "src/b.ts": "clean\n" }, "base")
  git(src, "checkout", "-qb", "pr")
  const r1 = commit({ "src/a.ts": "broken\n" }, "round 1")
  const r2 = commit({ "src/a.ts": fixA ? "clean\n" : "broken\n", "src/b.ts": "broken\n" }, "round 2: the fix, and the twin path it left")
  git(src, "checkout", "-q", "master")
  git(src, "merge", "-q", "--no-ff", "-m", "the PR lands", "pr")
  const merge = git(src, "rev-parse", "HEAD")
  const ref = commit({ "src/a.ts": "clean\n", "src/b.ts": "clean\n" }, "the next round's fix")
  return { src, base, r1, r2, merge, ref }
}
// a key: it runs at test/review/<name>.test.ts, so its imports are relative to that home
const cleanTest = (file: string): string =>
  `import test from "node:test"\nimport assert from "node:assert/strict"\nimport { readFileSync } from "node:fs"\ntest("${file} is clean", () => {\n  assert.equal(readFileSync(new URL("../../${file}", import.meta.url), "utf8"), "clean\\n")\n})\n`
const KEYS = (): [KeyDefect, KeyDefect] => [
  { id: "d1", file: "src/a.ts", line: 1, severity: "P1", claim: "a is broken", test: "key/a.ts", reference: "ref" },
  { id: "d2", file: "src/b.ts", line: 1, severity: "P1", claim: "b is broken", test: "key/b.ts", reference: "ref" },
]
function loopCase(work: string, s: ReturnType<typeof loopSource>, rounds?: Round[]): Case {
  const dir = join(work, "case")
  mkdirSync(join(dir, "key"), { recursive: true })
  writeFileSync(join(dir, "key", "a.ts"), cleanTest("src/a.ts"))
  writeFileSync(join(dir, "key", "b.ts"), cleanTest("src/b.ts"))
  const [a, b] = KEYS()
  const two = rounds ?? [
    { n: 1, head_sha: s.r1, key: [a] },
    { n: 2, head_sha: s.r2, key: [b] },
  ]
  return fakeCase({ id: "syn-loop", source: "loop", dir, key: two.flatMap((r) => r.key), loop: { base_sha: s.base, ref_sha: s.ref, rounds: two } })
}

test("loadCases: a malformed loop fails at load", () => {
  const dir = tmp("whl-bench-load-")
  const write = (toml: string, prMd = true): unknown => {
    rmSync(join(dir, "x"), { recursive: true, force: true })
    mkdirSync(join(dir, "x", "key"), { recursive: true })
    writeFileSync(join(dir, "x", "key", "a.ts"), cleanTest("src/a.ts"))
    if (prMd) writeFileSync(join(dir, "x", "pr.md"), "# t\n")
    writeFileSync(join(dir, "x", "case.toml"), toml)
    try {
      loadCases(dir)
      return "loaded"
    } catch (err) {
      return (err as Error).message
    }
  }
  const [B, R, H1, H2] = ["b", "c", "1", "2"].map((c) => c.repeat(40))
  const key = (id: string): string => `[[round.key]]\nid = "${id}"\nfile = "src/a.ts"\nline = 1\nseverity = "P1"\nclaim = "c"\ntest = "key/a.ts"\nreference = "ref"\n\n`
  const round = (n: number, keys: string): string => `[[round]]\nn = ${n}\nhead_sha = "${n === 1 ? H1 : H2}"\n\n${keys}`
  const toml = (rounds: string, tail = ""): string => `id = "x"\ntitle = "t"\nsize = "small"\nsource = "loop"\nsplit = "dev"\n\n[history]\nbase_sha = "${B}"\nref_sha = "${R}"\n\n${rounds}${tail}`
  const good = toml(round(1, key("d1")) + round(2, key("d2")))
  assert.equal(write(good), "loaded")
  assert.equal(write(toml(round(1, key("d1")) + round(2, ""))), "loaded", "a round may carry no key: it then expects accept")
  assert.match(String(write(toml(round(1, key("d1"))))), /exactly two \[\[round\]\] blocks, n = 1 then n = 2/)
  assert.match(String(write(toml(round(2, key("d1")) + round(1, key("d2"))))), /exactly two \[\[round\]\] blocks/)
  assert.match(String(write(toml(round(1, key("d1")) + round(2, key("d2")) + round(2, key("d3"))))), /exactly two \[\[round\]\] blocks/)
  assert.match(String(write(toml(round(1, key("d1")) + round(2, key("d1"))))), /a key id appears in two rounds/)
  assert.match(String(write(toml(round(1, key("d1")) + round(2, key("d2")), '[[key]]\nid = "k"\n'))), /keys live under their \[\[round\]\] blocks/)
  assert.match(String(write(good.replace(`ref_sha = "${R}"`, `ref_sha = "${H2}"`), false)), /a loop case carries pr\.md/)
  assert.match(String(write(toml(round(1, key("d1")) + round(2, key("d2"))).replace(`ref_sha = "${R}"`, "ref_sha = \"abc\""))), /history\.ref_sha: a full 40-hex sha/)
  assert.match(String(write(toml(round(1, key("d1")) + round(2, key("d2"))).replace(`head_sha = "${H2}"`, 'head_sha = ""'))), /round 2 head_sha: expected a non-empty string/)
})

test("check: a loop proves each round on its own head, and reads r1_resolved off the bytes", () => {
  const work = tmp("whl-bench-loopok-")
  const s = loopSource(work)
  const rows = checkLoop(loopCase(work, s), s.src)
  assert.deepEqual(
    rows.map((r) => [r.round, r.built, r.refs, r.hidden, r.problems]),
    [
      [1, true, "ok", true, []],
      [2, true, "ok", true, []],
    ],
  )
  assert.deepEqual(rows[0].keys.map(({ k, onHead, onRef }) => [k.id, onHead, onRef]), [["d1", "fail", "pass"]])
  assert.deepEqual(rows[1].keys.map(({ k, onHead, onRef }) => [k.id, onHead, onRef]), [["d2", "fail", "pass"]])
  assert.deepEqual(rows[1].carry?.map(({ k, onHead }) => [k.id, onHead]), [["d1", "pass"]], "round 1's key PASSES on round 2's head: the real fix resolved it")
  assert.equal(resolvedOf(rows[1].carry!), true)
})

test("check: a fix that leaves round 1's defect on board must key it again in round 2", () => {
  const work = tmp("whl-bench-loopstuck-")
  const s = loopSource(work, false)
  const kase = loopCase(work, s)
  const [, r2] = checkLoop(kase, s.src)
  assert.equal(resolvedOf(r2.carry!), false)
  assert.match(r2.problems.join("\n"), /round 1's key d1 still FAILS on round 2's head — a still-present defect must be a round-2 key/)
  const [a, b] = KEYS()
  const again = loopCase(work, s, [kase.loop!.rounds[0], { n: 2, head_sha: s.r2, key: [{ ...a, id: "d3" }, b] }])
  const healed = checkLoop(again, s.src)
  assert.deepEqual(
    healed.map((r) => r.problems),
    [[], []],
    "the same head, keyed again: sound",
  )
  assert.equal(resolvedOf(healed[1].carry!), false, "still on board, and now counted")
  // round 2's head must DESCEND from round 1's, or the door would not count round 1 as a prior
  git(s.src, "checkout", "-q", "-b", "side", s.base)
  git(s.src, "commit", "-q", "--allow-empty", "-m", "a side commit")
  const side = git(s.src, "rev-parse", "HEAD")
  const stray = checkLoop(loopCase(work, s, [kase.loop!.rounds[0], { n: 2, head_sha: side, key: [] }]), s.src)
  assert.match(stray[1].problems.join("\n"), /round 2's head does not descend from round 1's — the door would not count round 1 as a prior/)
})

test("runLoop: the rounds run in sequence, the first accept ends it, and r1_resolved is read before round 2 is levied", () => {
  const kase = loadCases().find((k) => k.id === "l1-prompted-stamp")!
  const calls: string[] = []
  const drive = (words: string[]) => {
    const scored: CaseScore[] = []
    const out = runLoop(kase, {
      advance: (n) => calls.push(`advance ${n}`),
      resolve: () => {
        calls.push("resolve")
        return true
      },
      levy: (round, branch) => {
        calls.push(`levy ${round.n} ${branch}`)
        return sc({ id: `x#r${round.n}`, source: "loop", verdict: words[round.n - 1] as CaseScore["verdict"], verdict_ok: false })
      },
      scored: (c) => scored.push(c),
    })
    return { out, scored }
  }
  const both = drive(["reject", "reject"])
  assert.deepEqual(calls, ["advance 1", "levy 1 r1", "advance 2", "resolve", "levy 2 r2"])
  assert.deepEqual(both.out.map((c) => [c.id, c.r1_resolved]), [
    ["x#r1", true],
    ["x#r2", true],
  ])
  assert.deepEqual(both.scored.map((c) => c.id), ["x#r1", "x#r2"], "each round is reported as it is scored")
  calls.length = 0
  const early = drive(["accept", "reject"])
  assert.deepEqual(calls, ["advance 1", "levy 1 r1"], "an accepted round 1 ends the loop: no advance, no resolve, no round 2")
  assert.deepEqual(early.out.map((c) => [c.verdict, c.r1_resolved]), [["accept", null]])
  assert.deepEqual(loopsOf(early.out), [{ id: "x", rounds_run: 1, accepted_at_round: 1, round2_coverage: null, round2_wall_min: null, r1_resolved: null }])
  calls.length = 0
  const dead = drive(["none", "reject"])
  assert.equal(dead.out.length, 2, "a round with no verdict is not an accept: the loop goes on")
  assert.deepEqual(loopsOf(dead.out), [{ id: "x", rounds_run: 2, accepted_at_round: null, round2_coverage: null, round2_wall_min: null, r1_resolved: true }])
})

test("a loop's repo grows one round at a time: round 1 cannot show the fix, and the door reads the rounds as one lineage", () => {
  const work = tmp("whl-bench-looprepo-")
  const s = loopSource(work)
  const kase = loopCase(work, s)
  const repo = materializeLoop(kase, join(work, "repo"), s.src)
  assert.equal(git(repo, "branch", "--show-current"), "r1")
  assert.deepEqual([git(repo, "rev-parse", "r1"), git(repo, "rev-parse", "master")], [s.r1, s.base])
  assert.throws(() => git(repo, "cat-file", "-e", `${s.r2}^{commit}`), /→ 128/, "round 2's commit — the fix — is not in round 1's world")
  assert.throws(() => git(repo, "cat-file", "-e", `${s.ref}^{commit}`), /→ 128/, "nor is the reference")

  // round 1's verdict lands in the store the way the door writes it
  const home = join(work, "home")
  const store = join(home, "sessions")
  const verdict = (word: string): void => {
    const seat = join(store, "s-1", "jobs", "j-1", "run", "data", "review", "verdict.json")
    mkdirSync(dirname(seat), { recursive: true })
    writeFileSync(seat, JSON.stringify({ verdict: word, repo, base: s.base, judgedFrom: s.base, head: s.r1, blocked: [{ id: "x-1", severity: "P1", location: { file: "src/a.ts", line_start: 1 } }], advisory: [] }))
  }
  assert.deepEqual(verdictsForBranch(repo, s.r1, { base: s.base, root: store }), [], "a first round has no prior")
  verdict("reject")
  advanceLoop(kase, repo, 2, s.src)
  assert.equal(git(repo, "branch", "--show-current"), "r2")
  assert.equal(git(repo, "rev-parse", "r2"), s.r2)
  assert.deepEqual([git(repo, "remote"), existsSync(`${repo}.r2.bundle`)], ["", false], "the bundle was the whole world: nothing is left to fetch from")

  // the door's own read (src/doors/ship.ts): round 1's verdict is a prior of round 2's levy — same repo path, descending heads
  assert.deepEqual(
    verdictsForBranch(repo, s.r2, { base: s.base, root: store }).map((p) => [p.verdict.head, p.verdict.verdict]),
    [[s.r1, "reject"]],
  )
  // …so the materialized program is handed round 1 down. MATERIALIZE-ONLY: no --from, no --unattended, the stub orchestrator
  const handDown = (out: string): Record<string, string> => {
    const r = run("bash", [WHL, "review", repo, "--base", "master", "--head", "r2", "--out", out, "--title", "a loop"], { env: { AGENTIC_OS_HOME: home, AGENTIC_OS_NOTIFY: "0", AGENTIC_OS_ORCHESTRATOR: join(import.meta.dirname, "orchestrator-stub.mjs"), WHL_GATE: "off", WHL_JEV_BIN: "/nonexistent-jev" }, timeout: 120_000 })
    assert.equal(r.code, 0, r.out)
    return Object.fromEntries([...readFileSync(join(out, "data", "review", "config.sh"), "utf8").matchAll(/^([A-Z_]+)='(.*)'$/gm)].map((m) => [m[1]!, m[2]!]))
  }
  const rejected = handDown(join(work, "prog-r2"))
  assert.equal(rejected.HEAD_BRANCH, "r2", "a named branch: the witness the merge arm needs on an accept")
  assert.equal(rejected.JUDGED_SPANS, `${s.base}:${s.r1} ${s.base}:${s.r2}`, "round 1's span rides down beside this round's")
  assert.equal(rejected.JUDGED_SPAN_FROM, s.base, "round 1 REJECTED: the round re-reads from the base — today's law")
  assert.equal(rejected.STOP_HISTORY, '[{"buckets":["a.ts:0"],"p0":false}]')
  verdict("accept")
  const accepted = handDown(join(work, "prog-r2-accept"))
  assert.equal(accepted.JUDGED_SPAN_FROM, s.r1, "an ACCEPTED round 1 moves the read forward: the delta starts at its head")
})

test("ref: a loop is adopted from two run dirs — one reference where EVERY round's kept tests pass", () => {
  const work = tmp("whl-bench-loopref-")
  const s = loopSource(work)
  const runDir = (head: string, file: string, name: string): string => {
    const dir = join(work, `run-${name}`)
    mkdirSync(join(dir, "data", "review", "repros", "test", "review"), { recursive: true })
    writeFileSync(join(dir, "data", "review", "verdict.json"), JSON.stringify({ verdict: "reject", base: s.base, head, blocked: [{ id: "x-1", severity: "P1", outcome: "incomplete-fix", location: { file, line_start: 1 }, repro: { test_path: `test/review/${name}.test.ts` } }], advisory: [] }))
    writeFileSync(join(dir, "data", "review", "repros", "test", "review", `${name}.test.ts`), cleanTest(file))
    return dir
  }
  const first = runDir(s.r1, "src/a.ts", "syn-a")
  const second = runDir(s.r2, "src/b.ts", "syn-b")
  const res = findLoopRef([first, second], { source: s.src })
  assert.deepEqual([res.base, res.heads], [s.base, [s.r1, s.r2]])
  assert.deepEqual(res.rounds.map((r) => r.shas[r.ref!]), [s.merge, s.ref], "each round's own earliest pass: the PR's landing, then the next round's fix")
  assert.equal(res.shas[res.ref!], s.ref, "the loop's reference: where EVERY round's keys pass")
  assert.deepEqual(res.rounds.map((r) => r.kept.map((k) => k.test)), [["syn-a.test.ts"], ["syn-b.test.ts"]])
  assert.throws(() => findLoopRef([second, first], { source: s.src }), /round 1's head .* is not an ancestor of round 2's/)
})

test("the CLI: score reads one loop round by its number", () => {
  const home = process.env.AGENTIC_OS_HOME!
  const runDir = join(home, "sessions", "s-loop", "jobs", "j-loop", "run")
  mkdirSync(join(runDir, "data", "review"), { recursive: true })
  writeFileSync(join(runDir, "data", "review", "verdict.json"), JSON.stringify({ verdict: "accept", blocked: [], advisory: [] }))
  const noRound = cli("score", runDir, "--case", "l1-prompted-stamp")
  assert.equal(noRound.status, 2, "one run dir is one round: the round must be named")
  assert.match(noRound.stderr, /--round 1\|2/)
  const round2 = cli("score", runDir, "--case", "l1-prompted-stamp", "--round", "2")
  assert.equal(round2.status, 0, round2.stderr)
  assert.match(round2.stdout, /^l1-prompted-stamp#r2\s+accept\s+NO\s+2\s+0/m, "an accept at a head whose key has two defects is the miss")
  assert.match(round2.stdout, /loop round2 coverage 0\.000/)
})
