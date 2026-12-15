// lever-delta — a round after a REJECT reads only the new bytes.
//
// The law it replaces (the unresolved era, principles-3003 r22) re-read
// the whole PR after every reject — 22 of 22 rounds that carried a
// judgedFrom were full-span — because a narrow reading once demoted an
// unfixed finding to "pre-existing" and let the merge proceed. The same
// safety is bought cheaper here: every finding the rejecting verdict
// blocked rides forward as its own repro (data/review/prior/, the
// door's write) and prove.sh runs it on HEAD before it classifies
// anything new. Absence is not a fix — only a passing repro is; a repro
// that cannot run is not a pass.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { prepareReview, reviewReceipt } from "../../src/doors/review.ts"
import { prepareRun } from "../../src/doors/run.ts"
import { abortJob, type JobRecord } from "../../src/adapters/store.ts"
import { DEFAULT_STOP, stopEligibility } from "../../src/doors/stop-rule.ts"

const ROOT = fileURLToPath(new URL("../..", import.meta.url))
const TEMPLATE = join(ROOT, "templates", "pr-review")
const BIN = join(ROOT, "bin", "whitehartlane")
const HOME = mkdtempSync(join(tmpdir(), "aos-lever-delta-"))
process.env.AGENTIC_OS_HOME = HOME
process.env.AGENTIC_OS_NOTIFY = "0"
test.after(() => rmSync(HOME, { recursive: true, force: true }))

const OK = "export const wait = (p) => { while (p.working) tick() }\n"
const FIXED = "export const wait = (p) => { while (p.working) tock() }\n"
const BUG = "export const wait = () => sleep(5000)\n"
const OTHER = "export const other = 1\n"
const P = "test/review/momentum-2.test.ts"
// the finding's own repro: fails on BUG, passes on OK — relative to a checkout
const REPRO = [
  'import assert from "node:assert/strict"',
  'import { readFileSync } from "node:fs"',
  'import test from "node:test"',
  'test("the wait observes state", () => {',
  '  assert.ok(!/sleep\\(/.test(readFileSync("src/wait.ts", "utf8")), "INV-1: the wait sleeps instead of observing")',
  '})',
  "",
].join("\n")

const finding = (over: Record<string, unknown> = {}) => ({
  id: "momentum-2",
  lens: "momentum",
  severity: "P1",
  claim: "the wait sleeps instead of observing",
  location: { file: "src/wait.ts", line_start: 1 },
  invariant: "INV-1",
  scenario: "a pane is still working when the wait returns",
  repro: { test_path: P, command: `node --test ${P}`, expected_failure: "INV-1: the wait sleeps" },
  fix_guarantee: "the wait returns only on observed not-working state",
  outcome: "introduced",
  proof: "repro fails on HEAD (x2), passes on BASE",
  ...over,
})

const g = (repo: string, ...a: string[]) => execFileSync("git", a, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()

// a repo: the trunk, then one commit per entry on feat (shas, oldest first)
function repoOf(where: string, trunk: Record<string, string>, commits: Record<string, string>[]) {
  const repo = join(where, "repo")
  mkdirSync(repo, { recursive: true })
  g(repo, "init", "-q", "-b", "main", ".")
  g(repo, "config", "user.email", "t@t.local")
  g(repo, "config", "user.name", "t")
  const put = (files: Record<string, string>) => {
    for (const [p, body] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, p)), { recursive: true })
      writeFileSync(join(repo, p), body)
    }
    g(repo, "add", "-A")
  }
  put(trunk)
  g(repo, "commit", "-qm", "base")
  const base = g(repo, "rev-parse", "main")
  g(repo, "checkout", "-qb", "feat")
  const heads = commits.map((files, i) => {
    put(files)
    g(repo, "commit", "-qm", `c${i + 1}`)
    return g(repo, "rev-parse", "HEAD")
  })
  return { repo, base, heads }
}

// a prior round's job dir: its verdict + the repros its teardown rode out
function priorRound(sid: string, jid: string, v: Record<string, unknown>, repros: Record<string, string> = {}, olderByMs = 0) {
  const review = join(HOME, "sessions", sid, "jobs", jid, "run", "data", "review")
  mkdirSync(review, { recursive: true })
  const seat = join(review, "verdict.json")
  writeFileSync(seat, JSON.stringify(v))
  // recency is the verdict's mtime (the store's law): pin it, never race it
  const at = new Date(Date.now() - olderByMs)
  utimesSync(seat, at, at)
  for (const [tp, body] of Object.entries(repros)) {
    mkdirSync(dirname(join(review, "repros", tp)), { recursive: true })
    writeFileSync(join(review, "repros", tp), body)
  }
}
const dropRounds = (...sids: string[]) => {
  for (const sid of sids) rmSync(join(HOME, "sessions", sid), { recursive: true, force: true })
}

const cfgOf = (dir: string) => readFileSync(join(dir, "data", "review", "config.sh"), "utf8")

// THE CARRIER: the rail never runs a hook in the materialized dir — it
// stages a copy (hooks/ + data/) into the job's run dir and runs them
// there. Booking only: no runner is spawned, and the test aborts its job.
const booked: JobRecord[] = []
test.after(() => {
  for (const job of booked) {
    try {
      abortJob(job, "lever-delta test", 0, "cli")
    } catch {
      /* the temp store is gone */
    }
  }
})
function stagedRun(dir: string): string {
  const admission = prepareRun(dir, { check: true })
  assert.ok(admission.ok, `the door's own admission must accept a program that carries prior/: ${JSON.stringify(admission)}`)
  const run = prepareRun(dir)
  assert.ok(run.ok && "job" in run, `the program must book: ${JSON.stringify(run)}`)
  booked.push(run.job)
  return run.job.dir
}
const spanOf = (cfg: string) => /^JUDGED_SPAN_FROM='([^']*)'$/m.exec(cfg)?.[1]
const spansOf = (cfg: string) => /^JUDGED_SPANS='([^']*)'$/m.exec(cfg)?.[1]
const openOf = (dir: string) => JSON.parse(readFileSync(join(dir, "data", "review", "prior", "open.json"), "utf8")) as Array<{ id: string }>
const materialize = (repo: string, out: string, mergeCmd = "true") =>
  prepareReview({ repo, base: "main", head: "feat", title: "t", mergeCmd, out }, join(ROOT, "templates"))

// a staged program the hooks can run in: the two checkouts, a lens
// roster, and whatever the door would have written under prior/
function staged(where: string, o: { src?: string; other?: [string, string]; open?: unknown[]; repros?: Record<string, string>; lenses?: { unit: string; rows: unknown[]; files?: Record<string, string> }[] }) {
  const dir = join(where, "prog")
  cpSync(TEMPLATE, dir, { recursive: true })
  for (const side of ["head", "base"]) {
    const at = join(dir, "data", "review", side)
    mkdirSync(join(at, "test", "review"), { recursive: true })
    mkdirSync(join(at, "src"), { recursive: true })
    writeFileSync(join(at, "src", "wait.ts"), side === "head" ? (o.src ?? BUG) : OK)
    writeFileSync(join(at, "src", "other.ts"), side === "head" ? (o.other?.[0] ?? OTHER) : (o.other?.[1] ?? OTHER))
  }
  mkdirSync(join(dir, "units"), { recursive: true })
  writeFileSync(join(dir, "data", "review", "files.txt"), "src/wait.ts\nsrc/other.ts\n")
  writeFileSync(join(dir, "data", "review", "files-all.txt"), "src/wait.ts\nsrc/other.ts\n")
  writeFileSync(
    join(dir, "data", "review", "config.sh"),
    "REPO='/tmp/lever-delta-fixture'\nBASE_BRANCH='main'\nBASE_SHA='0000000000000000000000000000000000000000'\nHEAD_BRANCH='feat'\nHEAD_SHA='1111111111111111111111111111111111111111'\nJUDGED_SPAN_FROM='0000000000000000000000000000000000000000'\nTITLE='fixture'\nAUTHOR=''\nMERGE_CMD=''\n",
  )
  if (o.open) {
    mkdirSync(join(dir, "data", "review", "prior"), { recursive: true })
    writeFileSync(join(dir, "data", "review", "prior", "open.json"), JSON.stringify(o.open))
    for (const [tp, body] of Object.entries(o.repros ?? {})) {
      mkdirSync(dirname(join(dir, "data", "review", "prior", "repros", tp)), { recursive: true })
      writeFileSync(join(dir, "data", "review", "prior", "repros", tp), body)
    }
  }
  for (const { unit, rows, files = {} } of o.lenses ?? []) {
    mkdirSync(join(dir, "units", unit), { recursive: true })
    writeFileSync(join(dir, "units", unit, "findings.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n")
    for (const [tp, body] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, "data", "review", "head", tp)), { recursive: true })
      writeFileSync(join(dir, "data", "review", "head", tp), body)
    }
  }
  return dir
}
const prove = (dir: string) => {
  const r = spawnSync("bash", [join(dir, "hooks", "prove.sh")], { encoding: "utf8", timeout: 120_000 })
  assert.equal(r.status, 0, `prove must produce a verdict: ${r.stdout}${r.stderr}`)
  return JSON.parse(readFileSync(join(dir, "data", "review", "verdict.json"), "utf8")) as {
    verdict: string
    blocked: Array<{ id: string; outcome: string; proof?: string; claim?: string; lens_id?: string; repro: { test_path: string; command: string }; fix_guarantee?: string }>
    advisory: Array<{ id: string; why: string }>
    adopt: Array<{ id: string; kind: string; test_path: string }>
    carried: string[]
    resolved: string[]
    stats: { proven: number }
  }
}

test("the span after a reject is the rejecting verdict's own head — its blocked findings ride forward as their repros", () => {
  const tmp = mkdtempSync(join(tmpdir(), "aos-ld-span-"))
  try {
    const { repo, base, heads } = repoOf(tmp, { "src/wait.ts": OK }, [{ "src/wait.ts": BUG }, { "src/other.ts": OTHER }])
    const [h1, h2] = heads
    priorRound("s-span", "j1", { verdict: "reject", repo, base, judgedFrom: base, head: h1, blocked: [finding()] }, { [P]: REPRO })

    const ready = materialize(repo, join(tmp, "prog"))
    assert.ok(ready.ok && !ready.skipped, `the levy must prepare (why: ${ready.ok ? "" : ready.why})`)
    const cfg = cfgOf(ready.dir)
    assert.equal(spanOf(cfg), h1, "INV-4: after a reject the round reads from the rejecting verdict's own head — only the new bytes")
    assert.equal(spansOf(cfg), `${base}:${h1} ${h1}:${h2}`, "the chain carries the rejecting round's span, then this one's (merge.sh folds them)")
    assert.equal(readFileSync(join(ready.dir, "data", "review", "prior", "repros", P), "utf8"), REPRO, "the repro rides at its own path, byte-identical")
    assert.deepEqual(openOf(ready.dir), [finding()], "open.json is the rejecting verdict's blocked list — id, claim, location, fix_guarantee, repro")
    assert.equal(ready.spanNote, undefined, "a narrow read carries no fallback note")
  } finally {
    rmSync(tmp, { recursive: true, force: true })
    dropRounds("s-span")
  }
})

test("a trunk that moved since the reject is not narrowed past — the new spans cannot tile from the new base", () => {
  const tmp = mkdtempSync(join(tmpdir(), "aos-ld-moved-"))
  try {
    const { repo, base: b1, heads } = repoOf(tmp, { "a.txt": "a\n" }, [{ "src/wait.ts": BUG }])
    const [h1] = heads
    // the trunk moves; the author merges it into the branch
    g(repo, "checkout", "-q", "main")
    writeFileSync(join(repo, "b.txt"), "b\n")
    g(repo, "add", "-A")
    g(repo, "commit", "-qm", "trunk")
    const b2 = g(repo, "rev-parse", "main")
    g(repo, "checkout", "-q", "feat")
    g(repo, "merge", "-q", "--no-edit", "-m", "merge trunk", "main")
    const h2 = g(repo, "rev-parse", "HEAD")
    priorRound("s-moved", "j1", { verdict: "reject", repo, base: b1, judgedFrom: b1, head: h1, blocked: [finding()] }, { [P]: REPRO })

    const ready = materialize(repo, join(tmp, "prog"))
    assert.ok(ready.ok && !ready.skipped, `the levy must prepare (why: ${ready.ok ? "" : ready.why})`)
    const cfg = cfgOf(ready.dir)
    assert.equal(spanOf(cfg), b2, "INV-4: a reject judged against the OLD trunk tip is not a reading start on the new one — the whole span is re-read")
    assert.equal(spansOf(cfg), `${b1}:${h1} ${b2}:${h2}`, "the chain tiles from the new base (the momentum-3100 shape)")
    assert.ok(!existsSync(join(ready.dir, "data", "review", "prior")), "nothing rides forward on a full re-read")
    writeFileSync(join(ready.dir, "data", "review", "verdict.json"), JSON.stringify({ verdict: "accept", blocked: [], carried: [] }))
    const m = spawnSync("bash", [join(ready.dir, "hooks", "merge.sh")], { encoding: "utf8", timeout: 60_000 })
    assert.equal(m.status, 0, `the sweep must fold this chain to the head: ${m.stderr}`)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
    dropRounds("s-moved")
  }
})

test("the fallback: a repro that is gone resets the span to the full era, and the receipt says why", () => {
  const tmp = mkdtempSync(join(tmpdir(), "aos-ld-fallback-"))
  try {
    const { repo, base, heads } = repoOf(tmp, { "src/wait.ts": OK }, [{ "src/wait.ts": BUG }, { "src/other.ts": OTHER }])
    const [h1, h2] = heads
    // tests-1's repro never rode out of its round
    priorRound("s-fallback", "j1", { verdict: "reject", repo, base, judgedFrom: base, head: h1, blocked: [finding(), finding({ id: "tests-1", lens: "tests", repro: { test_path: "test/review/tests-1.test.ts" } })] }, { [P]: REPRO })

    const ready = materialize(repo, join(tmp, "prog"))
    assert.ok(ready.ok && !ready.skipped, `the levy must prepare (why: ${ready.ok ? "" : ready.why})`)
    assert.equal(spanOf(cfgOf(ready.dir)), base, "INV-4: a finding the rail cannot track by its test is never narrowed past — never a silent narrow read")
    assert.ok(!existsSync(join(ready.dir, "data", "review", "prior", "open.json")), "a carry that cannot be whole carries nothing")
    const receipt = reviewReceipt(ready)
    assert.match(receipt, /the repro of tests-1 is gone/, "the receipt names what is missing")
    assert.match(receipt, /FULL unresolved era/, "and says the span is the whole era")
    assert.doesNotMatch(receipt, /momentum-2/, "only the finding that could not ride is named")

    // THE RECEIVER: the door's own CLI prints it (the receipt path — nothing is levied)
    const cli = spawnSync(process.execPath, [BIN, "review", repo, "--base", "main", "--head", "feat", "--out", join(tmp, "cli")], {
      encoding: "utf8",
      env: { ...process.env, WHL_GATE: "off" },
      timeout: 120_000,
    })
    assert.equal(cli.status, 0, cli.stderr)
    assert.match(cli.stdout, /review: the rejecting round at [0-9a-f]{8} is not narrowed past — the repro of tests-1 is gone/, `the operator reads: ${cli.stdout}`)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
    dropRounds("s-fallback")
  }
})

test("a repro path that escapes its seat is not a repro — the round falls back rather than read outside the prior job", () => {
  const tmp = mkdtempSync(join(tmpdir(), "aos-ld-escape-"))
  try {
    const { repo, base, heads } = repoOf(tmp, { "src/wait.ts": OK }, [{ "src/wait.ts": BUG }, { "src/other.ts": OTHER }])
    const [h1, h2] = heads
    // the file exists — one level above where a rode-out repro may live
    priorRound(
      "s-escape",
      "j1",
      { verdict: "reject", repo, base, judgedFrom: base, head: h1, blocked: [finding({ repro: { test_path: "../escape.test.ts" } })] },
      { "../escape.test.ts": REPRO },
    )
    const ready = materialize(repo, join(tmp, "prog"))
    assert.ok(ready.ok && !ready.skipped, `the levy must prepare (why: ${ready.ok ? "" : ready.why})`)
    assert.equal(spanOf(cfgOf(ready.dir)), base, "INV-4: a verdict names repros by path — one that leaves data/review/repros/ is gone, not carried")
    assert.ok(!existsSync(join(ready.dir, "data", "review", "prior")), "nothing was read from outside the seat")
    assert.match(reviewReceipt(ready), /the repro of momentum-2 is gone/)
    assert.equal(spansOf(cfgOf(ready.dir)), `${base}:${h1} ${base}:${h2}`)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
    dropRounds("s-escape")
  }
})

test("a re-levy at an unchanged head keeps that verdict's own span — and carries, or falls back when it cannot", () => {
  const tmp = mkdtempSync(join(tmpdir(), "aos-ld-relevy-"))
  try {
    const { repo, base, heads } = repoOf(tmp, { "src/wait.ts": OK }, [{ "src/wait.ts": BUG }, { "src/other.ts": OTHER }])
    const [h1, h2] = heads
    const round2 = { verdict: "reject", repo, base, judgedFrom: h1, head: h2, blocked: [finding({ outcome: "carried" })] }
    priorRound("s-relevy", "j1", round2, { [P]: REPRO })
    const again = materialize(repo, join(tmp, "a"))
    assert.ok(again.ok && !again.skipped)
    assert.equal(spanOf(cfgOf(again.dir)), h1, "an unchanged head re-reads its verdict's own span (unchanged)")
    assert.deepEqual(openOf(again.dir).map((o) => o.id), ["momentum-2"], "and the findings it blocked are carried again")

    dropRounds("s-relevy")
    priorRound("s-relevy", "j1", round2)
    const blind = materialize(repo, join(tmp, "b"))
    assert.ok(blind.ok && !blind.skipped)
    assert.equal(spanOf(cfgOf(blind.dir)), base, "INV-4: the same re-levy with the repro gone must not re-read a narrow span over an untracked finding")
    assert.match(reviewReceipt(blind), /FULL unresolved era/)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
    dropRounds("s-relevy")
  }
})

test("a round that carries earlier findings never skips as docs-only — their repros still owe this head a verdict", () => {
  const tmp = mkdtempSync(join(tmpdir(), "aos-ld-docs-"))
  try {
    const { repo, base, heads } = repoOf(tmp, { "src/wait.ts": OK, "README.md": "a\n" }, [{ "src/wait.ts": BUG }, { "README.md": "b\n" }])
    const [h1, h2] = heads
    // the round's own bytes are docs-only (the plain skip is pr-review.test.ts's pin)
    priorRound("s-docs", "j1", { verdict: "reject", repo, base, judgedFrom: base, head: h1, blocked: [finding()] }, { [P]: REPRO })
    const ready = materialize(repo, join(tmp, "prog"))
    assert.equal(spanOf(cfgOf(ready.dir)), h1, "sanity: the narrowed span is the docs-only commit")
    assert.ok(ready.ok && !ready.skipped, "INV-4: a carried finding must reach its verdict — a skip here strands it behind a reject forever")
    assert.deepEqual(openOf(ready.dir).map((o) => o.id), ["momentum-2"])
  } finally {
    rmSync(tmp, { recursive: true, force: true })
    dropRounds("s-docs")
  }
})

test("carry-forward end to end (door → staged run dir → intake → prove): the repro passes on the fixed head — resolved, and the round accepts", () => {
  const tmp = mkdtempSync(join(tmpdir(), "aos-ld-e2e-"))
  try {
    const { repo, base, heads } = repoOf(tmp, { "src/wait.ts": OK }, [{ "src/wait.ts": BUG }, { "src/wait.ts": FIXED }])
    const [h1] = heads
    priorRound("s-e2e", "j1", { verdict: "reject", repo, base, judgedFrom: base, head: h1, blocked: [finding()] }, { [P]: REPRO })
    const ready = materialize(repo, join(tmp, "prog"))
    assert.ok(ready.ok && !ready.skipped, `the levy must prepare (why: ${ready.ok ? "" : ready.why})`)
    const prog = stagedRun(ready.dir)
    assert.notEqual(prog, ready.dir, "sanity: the hooks run in the staged copy, never in the materialized dir")

    const intake = spawnSync("bash", [join(prog, "hooks", "intake.sh")], { encoding: "utf8", timeout: 120_000 })
    assert.equal(intake.status, 0, `intake must succeed: ${intake.stdout} ${intake.stderr}`)
    assert.equal(readFileSync(join(prog, "data", "review", "prior", "repros", P), "utf8"), REPRO, "the staged copy carries the door's write — data/ travels whole")
    assert.deepEqual(JSON.parse(readFileSync(join(prog, "data", "review", "prior", "open.json"), "utf8")), [finding()], "and open.json beside it — the carrier (prepareRun → stageRun → copyBeside) delivered both of the door's writes into the run dir the hooks read")
    assert.ok(!existsSync(join(prog, "data", "review", "head", P)), "sanity: nothing put the carried repro into the checkout")

    mkdirSync(join(prog, "units", "principles"), { recursive: true }) // the lenses found nothing in the new bytes
    const v = prove(prog)
    assert.equal(v.verdict, "accept")
    assert.deepEqual(v.resolved, ["momentum-2"], "a carried repro that passes on HEAD resolves its finding")
    assert.deepEqual(v.carried, [])
    assert.deepEqual(v.blocked, [])
    assert.equal(v.adopt.find((a) => a.id === "momentum-2")?.kind, "regression", "the fix's own test is offered for adoption")
    assert.equal(readFileSync(join(prog, "data", "review", "head", P), "utf8"), REPRO, "it ran at its own path — teardown's ride-out hands it to the fixer")
  } finally {
    rmSync(tmp, { recursive: true, force: true })
    dropRounds("s-e2e")
  }
})

test("a reject that names no span (a pre-delta verdict) at an unchanged head: the full era is re-read AND its findings are carried — no note", () => {
  const tmp = mkdtempSync(join(tmpdir(), "aos-ld-nospan-"))
  try {
    const { repo, base, heads } = repoOf(tmp, { "src/wait.ts": OK }, [{ "src/wait.ts": BUG }])
    const [h1] = heads
    // judgedFrom is absent: the verdict cannot say what it read
    priorRound("s-nospan", "j1", { verdict: "reject", repo, base, head: h1, blocked: [finding()] }, { [P]: REPRO })
    const ready = materialize(repo, join(tmp, "prog"))
    assert.ok(ready.ok && !ready.skipped, `the levy must prepare (why: ${ready.ok ? "" : ready.why})`)
    assert.equal(spanOf(cfgOf(ready.dir)), base, "with no span of its own to re-read, the round reads the full era")
    assert.deepEqual(openOf(ready.dir).map((o) => o.id), ["momentum-2"], "and still carries — a full read and the repros are belt and braces")
    assert.equal(ready.spanNote, undefined, "INV-4: nothing is missing, so the receipt claims nothing (never 'undefined')")
    assert.doesNotMatch(reviewReceipt(ready), /undefined/)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
    dropRounds("s-nospan")
  }
})

test("the whole chain on an unfixed head: the door carries, prove carries, merge refuses — and the guard reads what prove WROTE", () => {
  const tmp = mkdtempSync(join(tmpdir(), "aos-ld-chain-"))
  try {
    const { repo, base, heads } = repoOf(tmp, { "src/wait.ts": OK }, [{ "src/wait.ts": BUG }, { "src/other.ts": "export const other = 2\n" }])
    const [h1] = heads
    const marker = join(tmp, "merged.txt")
    priorRound("s-chain", "j1", { verdict: "reject", repo, base, judgedFrom: base, head: h1, blocked: [finding()] }, { [P]: REPRO })
    const ready = materialize(repo, join(tmp, "prog"), `touch ${marker}`)
    assert.ok(ready.ok && !ready.skipped, `the levy must prepare (why: ${ready.ok ? "" : ready.why})`)
    const prog = stagedRun(ready.dir)
    const intake = spawnSync("bash", [join(prog, "hooks", "intake.sh")], { encoding: "utf8", timeout: 120_000 })
    assert.equal(intake.status, 0, `intake must succeed: ${intake.stdout} ${intake.stderr}`)
    mkdirSync(join(prog, "units", "principles"), { recursive: true })

    const v = prove(prog)
    assert.equal(v.verdict, "reject")
    assert.deepEqual(v.carried, ["momentum-2"], "the finding is still open and the verdict says so")
    const seat = join(prog, "data", "review", "verdict.json")
    const reject = spawnSync("bash", [join(prog, "hooks", "merge.sh")], { encoding: "utf8", timeout: 60_000 })
    assert.notEqual(reject.status, 0, "a reject is exit 1 — the chain fails honestly")
    assert.ok(!existsSync(marker))

    // THE SEAM: were prove ever to say accept over its own carried list,
    // merge must read that list exactly as prove wrote it
    writeFileSync(seat, JSON.stringify({ ...v, verdict: "accept" }))
    const guard = spawnSync("bash", [join(prog, "hooks", "merge.sh")], { encoding: "utf8", timeout: 60_000 })
    assert.notEqual(guard.status, 0, "INV-4: an accept over a carried finding must not merge")
    assert.match(guard.stderr, /carried: momentum-2/, `the guard names what prove wrote: ${guard.stderr}`)
    assert.ok(!existsSync(marker))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
    dropRounds("s-chain")
  }
})

test("carry-forward: a repro the carry budget cannot reach is carry-unverified — still blocking, never dropped", () => {
  const tmp = mkdtempSync(join(tmpdir(), "aos-ld-budget-"))
  try {
    // the clock, driven for real: the first repro plants a marker and
    // every Date.now() after it reads 130s later — no production knob
    const jump = join(tmp, "jump")
    writeFileSync(join(tmp, "clock.cjs"), 'const fs = require("node:fs"); const real = Date.now.bind(Date)\nDate.now = () => real() + (fs.existsSync(process.env.WHL_LD_JUMP) ? 130_000 : 0)\n')
    const first = [
      'import { writeFileSync } from "node:fs"',
      'writeFileSync(process.env.WHL_LD_JUMP, "1")',
      "",
    ].join("\n")
    const dir = staged(tmp, {
      open: [finding({ id: "momentum-1", repro: { test_path: "test/review/momentum-1.test.ts" } }), finding()],
      repros: { "test/review/momentum-1.test.ts": first, [P]: REPRO },
    })
    const r = spawnSync("bash", [join(dir, "hooks", "prove.sh")], {
      encoding: "utf8",
      timeout: 120_000,
      env: { ...process.env, WHL_LD_JUMP: jump, NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require=${join(tmp, "clock.cjs")}`].filter(Boolean).join(" ") },
    })
    assert.equal(r.status, 0, `prove must still produce a verdict: ${r.stdout}${r.stderr}`)
    const v = JSON.parse(readFileSync(join(dir, "data", "review", "verdict.json"), "utf8")) as { verdict: string; blocked: Array<{ id: string; outcome: string; proof: string }>; carried: string[]; resolved: string[] }
    assert.deepEqual(v.resolved, ["momentum-1"], "the repro that ran before the budget is judged normally")
    assert.deepEqual(v.carried, ["momentum-2"], "INV-4: the one the budget cut is still blocking")
    assert.match(v.blocked[0]?.proof ?? "", /carry time budget/, `the receipt names the budget: ${JSON.stringify(v.blocked)}`)
    assert.equal(v.verdict, "reject")
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test("carry-forward: the repro still fails on HEAD — carried, BLOCKING, with no lens alive to re-report it", () => {
  const tmp = mkdtempSync(join(tmpdir(), "aos-ld-carried-"))
  try {
    const v = prove(staged(tmp, { src: BUG, open: [finding()], repros: { [P]: REPRO } }))
    assert.equal(v.verdict, "reject")
    assert.deepEqual(v.carried, ["momentum-2"])
    assert.equal(v.blocked.length, 1)
    assert.equal(v.blocked[0]?.outcome, "carried")
    assert.equal(v.blocked[0]?.repro.command, `node --test ${P}`, "the fixer gets the command that was run")
    assert.equal(v.blocked[0]?.fix_guarantee, finding().fix_guarantee, "and the guarantee, not just the claim")
    assert.deepEqual(v.resolved, [])
    assert.equal(v.adopt.find((a) => a.id === "momentum-2")?.kind, "repro", "adopt INTO the fix commit, like any blocking repro")
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test("carry-forward: a repro that cannot be verified on the new head — carry-unverified, still BLOCKING, never advisory", () => {
  const FLAP = (failsSecond: boolean) =>
    [
      'import assert from "node:assert/strict"; import { existsSync, writeFileSync } from "node:fs"; import test from "node:test"',
      failsSecond
        ? 'test("flaps", () => { if (existsSync(".flap-c")) assert.equal(1, 2, "second-run failure"); else writeFileSync(".flap-c", "1") })'
        : 'test("flaps", () => { if (!existsSync(".flap-c")) { writeFileSync(".flap-c", "1"); assert.equal(1, 2, "first-run failure") } })',
      "",
    ].join("\n")
  for (const [shape, bytes] of [
    ["the fix removed a module the repro imported", 'import "no-such-module"\n'],
    ["the repro now crashes instead of asserting", 'undefinedFunction_xyz()\n'],
    ["the repro passes, then fails (flaky)", FLAP(true)],
    ["the repro fails, then passes (flaky)", FLAP(false)],
  ] as const) {
    const tmp = mkdtempSync(join(tmpdir(), "aos-ld-unverified-"))
    try {
      const v = prove(staged(tmp, { src: FIXED, open: [finding()], repros: { [P]: bytes } }))
      assert.equal(v.verdict, "reject", `${shape}: INV-8 — a repro that cannot run is not a pass; an earlier finding stays a fact`)
      assert.deepEqual(v.carried, ["momentum-2"], shape)
      assert.equal(v.blocked[0]?.outcome, "carry-unverified", shape)
      assert.ok(!v.advisory.some((a) => a.id === "momentum-2"), `${shape}: never demoted to bogus/flaky (the new-finding rule would)`)
      assert.ok(!v.adopt.some((a) => a.id === "momentum-2"), `${shape}: never offered as a repro that was proven to fail`)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
})

test("the duplicate join: a lens finding on a carried repro is that finding — never a second block, never a second proof", () => {
  const tmp = mkdtempSync(join(tmpdir(), "aos-ld-dup-"))
  try {
    const dir = staged(tmp, {
      src: BUG,
      open: [finding()],
      repros: { [P]: REPRO },
      lenses: [
        // the same lens re-reports its own earlier finding, same repro
        { unit: "momentum", rows: [finding()], files: { [P]: REPRO } },
        // another lens cites the carried repro at its seat
        { unit: "principles", rows: [finding({ id: "principles-1", lens: "principles" })] },
      ],
    })
    const v = prove(dir)
    assert.equal(v.blocked.length, 1, `one repro is one finding: ${JSON.stringify(v.blocked.map((b) => [b.id, b.outcome]))}`)
    assert.deepEqual(v.carried, ["momentum-2"])
    assert.equal(v.stats.proven, 0, "a duplicate is not proven again")
    assert.deepEqual(
      v.advisory.filter((a) => /duplicate of carried momentum-2/.test(a.why)).map((a) => a.id).sort(),
      ["momentum-2", "principles-1"],
      "each duplicate is receipted in advisory, never silently dropped",
    )
    const ledger = readFileSync(join(dir, "data", "review", "ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l))
    assert.equal(ledger.filter((l) => l.outcome === "duplicate").length, 2)
    assert.equal(v.adopt.filter((a) => a.id === "momentum-2").length, 1)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test("a lens test that merely shares a carried path is NOT a duplicate — the carried bytes step aside and the lens's test is proven", () => {
  const tmp = mkdtempSync(join(tmpdir(), "aos-ld-twin-"))
  try {
    // a fresh lens numbers from 1: its own NEW finding lands on the path
    // an earlier finding's repro owns. Dropping it would lose a real bug.
    const LENS_TEST = [
      'import assert from "node:assert/strict"',
      'import { readFileSync } from "node:fs"',
      'import test from "node:test"',
      'test("the counter resets", () => {',
      '  assert.ok(readFileSync("src/other.ts", "utf8").includes("reset"), "the counter never resets")',
      '})',
      "",
    ].join("\n")
    const SIBLING = "test/review/momentum-2.carried.test.ts"
    const dir = staged(tmp, {
      src: BUG,
      other: ["export const counter = 1\n", "export const counter = 1 // reset\n"],
      open: [finding()],
      repros: { [P]: REPRO },
      lenses: [{ unit: "momentum", rows: [finding({ claim: "the counter never resets", location: { file: "src/other.ts", line_start: 1 } })], files: { [P]: LENS_TEST } }],
    })
    const v = prove(dir)
    assert.equal(readFileSync(join(dir, "data", "review", "head", P), "utf8"), LENS_TEST, "the lens's file is never overwritten")
    assert.equal(readFileSync(join(dir, "data", "review", "head", SIBLING), "utf8"), REPRO, "the carried bytes ran beside it")
    assert.deepEqual(
      v.blocked.map((b) => [b.outcome, b.repro.test_path]).sort(),
      [
        ["carried", SIBLING],
        ["introduced", P],
      ],
      "two different tests at one path are two findings, each proven on its own bytes",
    )
    assert.ok(!v.advisory.some((a) => /duplicate/.test(a.why)))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test("carry-forward: a repro whose own path AND its beside-seat both hold other files is carry-unverified — never overwritten, never dropped", () => {
  const tmp = mkdtempSync(join(tmpdir(), "aos-ld-seat-"))
  try {
    const LENS_TEST = ['import test from "node:test"', 'test("the lens own test", () => {})', ""].join("\n")
    const STRAY = ['import test from "node:test"', 'test("a file the author left at the beside-seat", () => {})', ""].join("\n")
    const SIBLING = "test/review/momentum-2.carried.test.ts"
    const dir = staged(tmp, { src: BUG, open: [finding()], repros: { [P]: REPRO }, lenses: [{ unit: "momentum", rows: [], files: { [P]: LENS_TEST } }] })
    // the lens's own test holds the repro's path, and a different file (an
    // adopted, edited copy) already sits at the beside-seat too
    writeFileSync(join(dir, "data", "review", "head", SIBLING), STRAY)
    const v = prove(dir)
    assert.equal(v.verdict, "reject", "INV-8: a carried repro that cannot run at its own bytes is not a pass")
    assert.deepEqual(v.carried, ["momentum-2"])
    assert.equal(v.blocked.length, 1)
    assert.equal(v.blocked[0]?.outcome, "carry-unverified")
    assert.equal(v.blocked[0]?.repro.test_path, SIBLING, "the receipt names the seat it could not take")
    assert.match(v.blocked[0]?.proof ?? "", /holds a different file/)
    assert.equal(readFileSync(join(dir, "data", "review", "head", SIBLING), "utf8"), STRAY, "the checkout's own file is never overwritten")
    assert.equal(readFileSync(join(dir, "data", "review", "head", P), "utf8"), LENS_TEST, "nor the lens's")
    assert.ok(!v.advisory.some((a) => a.id === "momentum-2"), "never demoted to advisory")
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test("carry-forward: an open finding whose repro is not under data/review/prior/repros is carry-unverified — still blocking, never advisory", () => {
  // the door writes open.json only when every repro rode out (it falls back to
  // the full era otherwise) — this is prove's OWN door for a staging that lost
  // one anyway: what cannot run is not a pass
  const tmp = mkdtempSync(join(tmpdir(), "aos-ld-norepro-"))
  try {
    const v = prove(staged(tmp, { src: BUG, open: [finding()], repros: {} }))
    assert.equal(v.verdict, "reject")
    assert.deepEqual(v.carried, ["momentum-2"])
    assert.equal(v.blocked.length, 1)
    assert.equal(v.blocked[0]?.outcome, "carry-unverified")
    assert.match(v.blocked[0]?.proof ?? "", /its repro is not under data\/review\/prior\/repros/)
    assert.ok(!v.advisory.some((a) => a.id === "momentum-2"), "never demoted to advisory")
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test("ONE ID, ONE FINDING — a carried finding and a fresh lens finding that share an id each reach the fix list exactly once (the real prove.sh, then the real divide.sh)", () => {
  // a lens numbers from 1 every round, so its 2nd finding this round is
  // "momentum-2" too. The fix list (#315) and the overrule file (ship.ts
  // shipCheck) both key a blocked row by id: two rows on one id read as ONE
  // finding twice — the fixer saw the newcomer twice and never the carried
  // claim, and one recorded "why" answered both.
  const tmp = mkdtempSync(join(tmpdir(), "aos-ld-oneid-"))
  const carried = finding()
  const NEW = finding({ claim: "the counter never resets", location: { file: "src/other.ts", line_start: 1 } })
  const OTHERS = ["export const counter = 1\n", "export const counter = 1 // reset\n"] as [string, string]
  const LENS_TEST = [
    'import assert from "node:assert/strict"',
    'import { readFileSync } from "node:fs"',
    'import test from "node:test"',
    'test("the counter resets", () => {',
    '  assert.ok(readFileSync("src/other.ts", "utf8").includes("reset"), "the counter never resets")',
    '})',
    "",
  ].join("\n")
  const idsOf = (v: ReturnType<typeof prove>) => v.blocked.map((b) => b.id).sort()
  try {
    // 1. THE RECEIVER: one carried finding + one newcomer on the same id
    const dir = staged(tmp, { src: BUG, other: OTHERS, open: [carried], repros: { [P]: REPRO }, lenses: [{ unit: "momentum", rows: [NEW], files: { [P]: LENS_TEST } }] })
    const v = prove(dir)
    assert.deepEqual(v.carried, [carried.id], "the carried finding keeps the id it was flagged with")
    const divide = spawnSync("bash", [join(dir, "hooks", "divide.sh")], { encoding: "utf8", timeout: 60_000 })
    assert.equal(divide.status, 0, `divide must render the list: ${divide.stdout}${divide.stderr}`)
    const fb = readFileSync(join(dir, "feedback", "author.md"), "utf8")
    assert.deepEqual([...fb.matchAll(/^### (.+?) — .*$/gm)].map((m) => m[1]).sort(), ["momentum-2", "momentum-2-2"], "each finding has exactly one block — never the newcomer twice")
    assert.equal(fb.split(String(carried.claim)).length - 1, 1, "the carried claim is in the fix list exactly once")
    assert.equal(fb.split(String(NEW.claim)).length - 1, 1, "and the newcomer's exactly once")
    const plan = JSON.parse(readFileSync(join(dir, "data", "review", "fix-plan.json"), "utf8")) as Array<{ findings: string[] }>
    assert.deepEqual(plan.flatMap((it) => it.findings).sort(), ["momentum-2", "momentum-2-2"], "the plan carries each finding under exactly one item")
    const newcomer = v.blocked.find((b) => b.claim === NEW.claim)
    assert.equal(newcomer?.id, "momentum-2-2", "the newcomer takes the next free id")
    assert.equal(newcomer?.lens_id, "momentum-2", "and keeps the id its lens minted")

    // 2. the next FREE id: an id a later round already gave a newcomer stays taken
    const P2 = "test/review/momentum-2-2.test.ts"
    const again = prove(
      staged(join(tmp, "b"), {
        src: BUG,
        other: OTHERS,
        open: [carried, finding({ id: "momentum-2-2", claim: "the latch never clears", repro: { test_path: P2 } })],
        repros: { [P]: REPRO, [P2]: LENS_TEST },
        lenses: [{ unit: "momentum", rows: [NEW], files: { [P]: LENS_TEST } }],
      }),
    )
    assert.deepEqual(again.carried, ["momentum-2", "momentum-2-2"])
    assert.deepEqual(idsOf(again), ["momentum-2", "momentum-2-2", "momentum-2-3"], `no id is reused while the verdict still names it: ${JSON.stringify(idsOf(again))}`)

    // 3. an id RESOLVED this round is taken too — its adopt entry still speaks it
    const fixed = prove(staged(join(tmp, "c"), { src: FIXED, other: OTHERS, open: [carried], repros: { [P]: REPRO }, lenses: [{ unit: "momentum", rows: [NEW], files: { [P]: LENS_TEST } }] }))
    assert.deepEqual(fixed.resolved, [carried.id])
    assert.deepEqual(idsOf(fixed), ["momentum-2-2"], "the newcomer does not step onto an id this verdict just resolved")
    assert.equal(fixed.verdict, "reject", "the newcomer still blocks")
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test("merge refuses an accept that still names a carried finding — on both merge arms; unreadable carried refuses too", () => {
  const tmp = mkdtempSync(join(tmpdir(), "aos-ld-guard-"))
  try {
    const { repo, base, heads } = repoOf(tmp, { "src/wait.ts": OK }, [{ "src/wait.ts": BUG }, { "src/other.ts": OTHER }])
    const [h1, h2] = heads
    const marker = join(tmp, "merged.txt")
    const gate = (name: string, carried: unknown, mergeCmd: string) => {
      const dir = join(tmp, name)
      mkdirSync(join(dir, "hooks"), { recursive: true })
      mkdirSync(join(dir, "data", "review"), { recursive: true })
      cpSync(join(TEMPLATE, "hooks", "merge.sh"), join(dir, "hooks", "merge.sh"))
      writeFileSync(
        join(dir, "data", "review", "config.sh"),
        [
          `REPO='${repo}'`,
          "BASE_BRANCH='main'",
          `BASE_SHA='${base}'`,
          "HEAD_BRANCH='feat'",
          `HEAD_SHA='${h2}'`,
          "TITLE='t'",
          `MERGE_CMD='${mergeCmd}'`,
          `JUDGED_SPANS='${base}:${h1} ${h1}:${h2}'`,
          "",
        ].join("\n"),
      )
      writeFileSync(join(dir, "data", "review", "verdict.json"), JSON.stringify({ verdict: "accept", blocked: [], carried }))
      const r = spawnSync("bash", [join(dir, "hooks", "merge.sh")], { encoding: "utf8", timeout: 60_000 })
      const outcome = readFileSync(join(dir, "data", "review", "merge.json"), "utf8")
      return { status: r.status, stderr: r.stderr, outcome }
    }

    // the MERGE_CMD arm
    const a = gate("arm-a", ["bug-1"], `touch ${marker}`)
    assert.notEqual(a.status, 0, "INV-4: a verdict may not say accept while a carried finding still blocks")
    assert.match(a.stderr, /carried: bug-1/, "the refusal names the finding")
    assert.ok(!existsSync(marker), "nothing merged")
    assert.match(a.outcome, /"outcome":"refused"/, "the watcher's seat records the refusal")
    // the local arm (plain `whl review`, no --merge-cmd): the trunk must not move
    const trunk = g(repo, "rev-parse", "main")
    const b = gate("arm-b", ["bug-1"], "")
    assert.notEqual(b.status, 0, "the guard sits before both arms")
    assert.match(b.stderr, /carried: bug-1/)
    assert.equal(g(repo, "rev-parse", "main"), trunk, "the local merge never ran")
    // malformed carried = cannot read the answer = refuses
    const c = gate("arm-c", "garbage", `touch ${marker}`)
    assert.notEqual(c.status, 0, "a carried field that is not a list is not an empty one")
    assert.ok(!existsSync(marker))
    // a NON-EMPTY list refuses whatever its entries: one null or "" entry is
    // still one carried entry, never "nothing carried" (a plain join says "")
    for (const [arm, entry] of [
      ["arm-e", null],
      ["arm-f", ""],
    ] as const) {
      const r = gate(arm, [entry], `touch ${marker}`)
      assert.notEqual(r.status, 0, `${arm}: INV-4 — carried [${JSON.stringify(entry)}] is one carried entry, not an empty list`)
      assert.ok(!existsSync(marker), `${arm}: nothing merged`)
    }
    // control: nothing carried → the same tiling merges
    const d = gate("arm-d", [], `touch ${marker}`)
    assert.equal(d.status, 0, `an accept with nothing carried merges: ${d.stderr}`)
    assert.ok(existsSync(marker))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test("two rejects, then an accept: the new spans still tile, and the unanswered-P0 guard still refuses on them", () => {
  const tmp = mkdtempSync(join(tmpdir(), "aos-ld-tiling-"))
  try {
    const BUGGY = "export const bug = 1 // the P0 lives here\n"
    const FIXED_BUG = "export const bug = 2 // fixed\n"
    const A = [
      'import assert from "node:assert/strict"',
      'import { readFileSync } from "node:fs"',
      'test("the P0 is gone", () => {',
      '  assert.ok(!readFileSync("src/bug.ts", "utf8").includes("the P0"), "the P0 still lives here")',
      '})',
      "",
    ].join("\n")
    for (const [label, lastCommit, allowed] of [
      ["answered", { "src/bug.ts": FIXED_BUG }, true],
      ["unanswered", { "README.md": "docs only\n" }, false],
    ] as const) {
      const where = join(tmp, label)
      // round 1 rejects a P1; round 2's commit answers it and lands a P0,
      // so round 2 rejects with the P0 ALONE — every bucket of a P0 round
      // is a candidate, so a second unchanged file would mask the rule
      // under test: the comparison must start at the P0's FLAGGING head
      // (h2), never at its span's start (h1), where the file legitimately
      // differs
      const { repo, base, heads } = repoOf(where, { "src/keep.ts": "export const keep = 1\n" }, [{ "src/other.ts": OTHER }, { "src/other.ts": "export const other = 2\n", "src/bug.ts": BUGGY }, lastCommit])
      const [h1, h2, h3] = heads
      const p1 = finding({ id: "momentum-1", location: { file: "src/other.ts", line_start: 1 }, repro: { test_path: "test/review/momentum-1.test.ts" } })
      const p0 = finding({ id: "tests-1", lens: "tests", severity: "P0", claim: "the P0 in src/bug.ts", location: { file: "src/bug.ts", line_start: 1 }, repro: { test_path: "test/review/tests-1.test.ts" } })
      priorRound(`s-tile-${label}`, "j1", { verdict: "reject", repo, base, judgedFrom: base, head: h1, blocked: [p1] }, { "test/review/momentum-1.test.ts": REPRO }, 2000)
      priorRound(`s-tile-${label}`, "j2", { verdict: "reject", repo, base, judgedFrom: h1, head: h2, blocked: [p0] }, { "test/review/tests-1.test.ts": A })

      const marker = join(where, "merged.txt")
      const ready = materialize(repo, join(where, "prog"), `touch ${marker}`)
      assert.ok(ready.ok && !ready.skipped, `${label}: the levy must prepare (why: ${ready.ok ? "" : ready.why})`)
      const cfg = cfgOf(ready.dir)
      assert.equal(spansOf(cfg), `${base}:${h1} ${h1}:${h2} ${h2}:${h3}`, `${label}: each round's span starts where the last ended`)
      assert.deepEqual(openOf(ready.dir).map((o) => o.id), ["tests-1"], `${label}: the newest reject's blocked list rides forward`)
      // an accept fabricated over that history (the attack the gate exists for)
      writeFileSync(join(ready.dir, "data", "review", "verdict.json"), JSON.stringify({ verdict: "accept", blocked: [], carried: [] }))
      const m = spawnSync("bash", [join(ready.dir, "hooks", "merge.sh")], { encoding: "utf8", timeout: 60_000 })
      if (allowed) {
        assert.equal(m.status, 0, `${label}: the new spans tile and the P0 was answered — the merge must land: ${m.stderr}`)
        assert.ok(existsSync(marker))
      } else {
        assert.notEqual(m.status, 0, `${label}: src/bug.ts is unchanged since the round that flagged it`)
        assert.match(m.stderr, /UNANSWERED P0/, "the unanswered-P0 guard still reads the new spans (history i ↔ span i)")
        assert.ok(!existsSync(marker))
      }
      // a link dropped from the chain is a GAP, whatever the verdict says
      writeFileSync(
        join(ready.dir, "data", "review", "config.sh"),
        cfg.replace(/^JUDGED_SPANS=.*$/m, `JUDGED_SPANS='${base}:${h1} ${h2}:${h3}'`),
      )
      rmSync(marker, { force: true })
      const gap = spawnSync("bash", [join(ready.dir, "hooks", "merge.sh")], { encoding: "utf8", timeout: 60_000 })
      assert.notEqual(gap.status, 0, `${label}: the sweep must still prove the tiling`)
      assert.match(gap.stderr, /GAP/)
      assert.ok(!existsSync(marker))
      dropRounds(`s-tile-${label}`)
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test("a carried finding is a STUCK bucket — persistence is unfinished work, never diminishing returns", () => {
  // the carried entry keeps the location it was flagged at, so its
  // bucket key (basename + 40-line window) is the flagging round's own
  const flagged = finding()
  const carried = { ...flagged, outcome: "carried" }
  const e = stopEligibility([[flagged], [carried, finding({ id: "momentum-9", location: { file: "src/other.ts", line_start: 3 } })]], DEFAULT_STOP)
  assert.equal(e.eligible, false)
  assert.deepEqual(e.stuck, ["wait.ts:0"], "the same root cause in two rounds is stuck, not novel")
  assert.equal(e.novel, 1, "only the new bytes' finding counts as novel")
  // the cold twin merge.sh's banner reads agrees
  const tmp = mkdtempSync(join(tmpdir(), "aos-ld-stop-"))
  try {
    const verdict = join(tmp, "verdict.json")
    writeFileSync(verdict, JSON.stringify({ verdict: "reject", blocked: [carried] }))
    const banner = spawnSync("node", [join(TEMPLATE, "hooks", "stop-rule.mjs"), verdict, JSON.stringify([{ buckets: ["wait.ts:0"], p0: false }]), "{}"], { encoding: "utf8" })
    assert.equal(banner.status, 0, banner.stderr)
    assert.equal(banner.stdout, "", "no diminishing-returns banner over a carried finding")
    assert.deepEqual(JSON.parse(readFileSync(join(tmp, "stop.json"), "utf8")).stuck, ["wait.ts:0"])
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
