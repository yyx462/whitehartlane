// the round cap's pure seat (the owner's ruling: two rounds are the hard
// boundary). Pinned here:
//   the counter — the leading REJECT rows, newest first, until the first
//   ACCEPT; a dead round is transparent; rows at ONE head are rounds
//   max_rounds — the BASE commit's value, default 2, never below 1
//   the two texts — the door's receipt and the merge stage's banner say
//   the same round, the same exits
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { DEFAULT_STOP, capBanner, capExits, capRefusal, rejectedRounds, stopConfigOf } from "../../src/doors/stop-rule.ts"

const A = "a".repeat(40)
const B = "b".repeat(40)
const C = "c".repeat(40)
// one verdict as the door hands it to the counter (verdictsForBranch's
// rows, unwrapped), NEWEST FIRST
const row = (verdict: string | undefined, head: string) => ({ verdict, head, blocked: [] })
const newestFirst = (...rows: ReturnType<typeof row>[]) => rows

test("rejectedRounds: 0, 1, 2, 3 rejects — rows at ONE head are rounds, not one", () => {
  assert.equal(rejectedRounds([]), 0)
  assert.equal(rejectedRounds(newestFirst(row("accept", A))), 0)
  assert.equal(rejectedRounds(newestFirst(row("reject", A))), 1)
  assert.equal(rejectedRounds(newestFirst(row("reject", B), row("reject", A))), 2)
  assert.equal(rejectedRounds(newestFirst(row("reject", C), row("reject", B), row("reject", A))), 3)
  // the re-levy at the SAME head after two rejects still counts two (shipCheck
  // folds rows at one head into one round; the cap does not — each levy spent)
  assert.equal(rejectedRounds(newestFirst(row("reject", A), row("reject", A))), 2, "two verdicts at one head are two spent rounds")
  assert.equal(rejectedRounds(newestFirst(row("reject", A), row("reject", A), row("reject", A))), 3)
})

test("rejectedRounds: an accept resets the count; a dead round does not count", () => {
  // newest first: a reject AFTER an accept counts from zero — r1's streak ended at the accept
  assert.equal(rejectedRounds(newestFirst(row("reject", C), row("accept", B), row("reject", A))), 1)
  assert.equal(rejectedRounds(newestFirst(row("accept", B), row("reject", A))), 0)
  // the head with no verdict (a dead round) is transparent: two rejects
  // with a dead round between them are TWO, never three — and never a reset
  assert.equal(rejectedRounds(newestFirst(row("reject", C), row(undefined, B), row("reject", A))), 2)
  assert.equal(rejectedRounds(newestFirst(row("reject", C), row(undefined, B), row("accept", A))), 1)
  // a verdict string the rail does not write is not a round either
  assert.equal(rejectedRounds(newestFirst(row("reject", C), row("refused", B), row("reject", A))), 2)
})

test("max_rounds: the BASE commit's value governs, default 2, never below 1", () => {
  assert.equal(DEFAULT_STOP.maxRounds, 2)
  const tmp = mkdtempSync(join(tmpdir(), "aos-cap-seat-"))
  const repo = join(tmp, "repo")
  try {
    mkdirSync(repo, { recursive: true })
    const g = (...a: string[]) => execFileSync("git", a, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
    g("init", "-q", "-b", "main", ".")
    g("config", "user.email", "t@t.local")
    g("config", "user.name", "t")
    writeFileSync(join(repo, "a.ts"), "export const a = 1\n")
    g("add", "-A")
    g("commit", "-qm", "base")
    // no contract on the base: the default, for an absent key and for a
    // [stop] block that names the others only
    assert.equal(stopConfigOf(repo, { base: g("rev-parse", "main") }).maxRounds, 2)
    assert.equal(stopConfigOf(repo).maxRounds, 2)
    // each value lands on the base in turn (checkout FIRST — a dirty
    // worktree refuses the checkout)
    const onBase = (block: string) => {
      g("checkout", "-q", "main")
      writeFileSync(join(repo, "review-gate.toml"), `[stop]\n${block}\n`)
      g("add", "-A")
      g("commit", "-qm", "contract")
      const sha = g("rev-parse", "HEAD")
      return { cfg: stopConfigOf(repo, { base: sha }), sha }
    }
    const three = onBase("min_rounds = 2\nmax_rounds = 3")
    assert.equal(three.cfg.maxRounds, 3, "the owner's value")
    assert.equal(three.cfg.minRounds, 2, "the siblings are untouched")
    assert.equal(onBase("max_rounds = 1").cfg.maxRounds, 1, "one is a legal cap: the first reject ends the loop")
    assert.equal(onBase("max_rounds = 2.9").cfg.maxRounds, 2, "floored")
    for (const bad of ["0", "-3", '"5"', "true"]) {
      assert.equal(onBase(`max_rounds = ${bad}`).cfg.maxRounds, 2, `max_rounds = ${bad} is not a number ≥ 1 — the default`)
    }
    // the PR's own tree cannot raise it: a HEAD-only edit never answers
    g("checkout", "-q", "-b", "feat", three.sha)
    writeFileSync(join(repo, "review-gate.toml"), "[stop]\nmax_rounds = 9\n")
    g("add", "-A")
    g("commit", "-qm", "self-raised")
    assert.equal(stopConfigOf(repo, { base: three.sha }).maxRounds, 3, "the base says 3; the PR's 9 is not read")
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test("the two texts: one round, one max, the same two exits", () => {
  const common = { rejected: 2, max: 2, verdictPath: "/store/s-r2/jobs/j1/run/data/review/verdict.json", head: B, repo: "/r", pr: "42" } as const
  const overrule = "the overrule door, AT THE LAST JUDGED HEAD: whl ship /r --pr 42 --overrule <file.json>, every blocked finding answered with a one-line why (it merges exactly the bytes that verdict judged)"
  const limit = "A fix pushed after the cap cannot be re-reviewed yet: its head has no verdict to overrule, and this door refuses its levy"
  const atCap = `two legal exits — (1) ${overrule}; (2) ask the owner, who may grant one more round (--extra-round, on record). ${limit}`
  // the extra round rejected too: what remains names every real exit, and
  // never the spent flag
  const spent = `what remains — (1) ${overrule}; (2) the verify-only exit for a pushed fix (another PR, in flight — not shipped yet); (3) the owner raising [stop] max_rounds in the trunk's review-gate.toml (a visible, versioned change). ${limit}`
  assert.equal(capExits("/r", "42", { extra: true }), atCap, "at the cap the single extra round is still to grant")
  assert.equal(capExits("/r", "42", { extra: false }), spent, "past it, the owner is the only exit")
  assert.equal(capExits("/r", "42"), spent, "unknown is never offered: the flag is named only when the grant is known to stand")
  assert.match(capExits("/r"), /whl ship \/r --pr <n> --overrule <file\.json>/, "without a PR number the spell keeps its placeholder")

  const refusal = capRefusal({ ...common, extra: true, feedbackDir: "/store/s-r2/jobs/j1/run/feedback" })
  assert.match(refusal, /^REFUSED — round 2 of max 2: /)
  assert.match(refusal, /the next levy would be round 3; nothing is booked\n/)
  assert.match(refusal, new RegExp(`reject at ${B.slice(0, 12)}\\): ${common.verdictPath} — its feedback: /store/s-r2/jobs/j1/run/feedback/\n`))
  assert.ok(refusal.endsWith(`  ${atCap}`), `the receipt carries the exits verbatim:\n${refusal}`)
  assert.equal(refusal.split("\n").length, 3, "three lines: the fact, the last verdict, the exits")
  assert.ok(!/force/.test(refusal), "the receipt never says --force lifts the cap")
  // a feedback dir that is not there to read is not promised
  assert.ok(!capRefusal({ ...common, extra: true }).includes("feedback"), "no feedback/ in the store, no feedback/ in the receipt")
  // past the extra round: the receipt says so and offers only the owner
  const past = capRefusal({ ...common, rejected: 3, extra: false })
  assert.match(past, /^REFUSED — round 3 of max 2: .*the next levy would be round 4; nothing is booked — and past the one extra round --extra-round buys\n/)
  assert.ok(past.endsWith(`  ${spent}`))

  // the banner merge.sh prints when the last allowed round REJECTS: the
  // next door refuses at the same round
  assert.equal(capBanner({ round: 2, max: 2, repo: "/r", pr: "42" }), `merge: round 2 of max 2 — the round cap is reached: the NEXT whl review levy on this branch will be refused. ${atCap}`)
  // …and when the EXTRA round rejects: spent, the owner only
  assert.equal(capBanner({ round: 3, max: 2, repo: "/r", pr: "42" }), `merge: round 3 of max 2 — the extra round is spent: the NEXT whl review levy on this branch will be refused. ${spent}`)
  // the threshold has ONE seat: a round under the cap has nothing to announce
  assert.equal(capBanner({ round: 3, max: 5, repo: "/r" }), "")
  assert.equal(capBanner({ round: 1, max: 2, repo: "/r" }), "")
})
