# ADR 0020 — the loop case: one PR, two rounds, keyed per round

Date: 2026-12-16 · Ships: PR "review bench: a loop case" · Parent: ADR 0018
(the review bench's rules)

## Decision

A **loop** case is one real PR reviewed at two heads it really had: round 1,
the PR's own fix commit, round 2. Every other case in the pool is one review
pass. The bench still runs no fixer — the fix between the rounds is replayed
from history, never written by an agent. `l1-prompted-stamp` is the first:
PR #269 (fixing #266), round 1 at `e2ebc7a8`, round 2 at `8033810`, reference
`68f859e`. It is the instrument for a "round 2 reads only the fix" change in
the rail: such a change is scored on what it catches at round 2 given THAT
fix, and on whether it can tell that the fix resolved round 1.

### The shape

- `source = "loop"`, no `expect`, and a `[history]` block carrying
  `base_sha` and `ref_sha` only. Then exactly two `[[round]]` blocks — `n`,
  `head_sha` — each with its own `[[round.key]]` rows. A key id belongs to
  one round. `loadCases` refuses a missing or mis-ordered round block, a key
  id in two rounds, and a top-level `[[key]]`.
- Exactly two because every measure the scorer derives from a loop is
  round-2-specific: `loop_round2_coverage`, `loop_round2_wall_p50`,
  `r1_resolved`. A third round needs a new measure, not a longer array.
- `Case.key` stays every round's keys, flattened, so a reader that never
  looks at `Case.loop` — the `cases` verb, `exposedKeys` — needs no loop
  branch.

### Keyed per round

- Round n is its own review pass, `<id>#r<n>` (`roundId`, `roundView`),
  scored on THAT round's keys alone, by the unchanged matching rule (ADR
  0018 §The matching rule). A finding filed at round 1 that matches only a
  round-2 key is `extra` there, never a hit.
- A round expects `reject` unless its key is empty (`expectOf`).
- Each key is the repro the old rail proved at that head. It must fail on an
  assertion there and pass on the reference, as for a history case.

### The reference

- The earliest trunk merge CONTAINING the last round's head where EVERY
  round's kept tests pass (`findLoopRef`). Each round's own search runs
  first (`findRef` on its own head, ADR 0018 §History keys); the common
  candidates are the last round's list, because a trunk merge containing the
  last head contains every earlier round's. No candidate before a round's
  own earliest pass can satisfy that round, so the scan starts at the latest
  of those passes.
- Base and heads are read off the rounds' own `verdict.json`. Rounds judged
  against different bases are refused — not one PR — and so is a round-2
  head that does not descend from round 1's.
- For `l1-prompted-stamp` the reference is the PR's own override-merge.

### The loop's measures

- **`r1_resolved`** — do round 1's key tests pass on round 2's head? It is
  READ off the bytes: the tests are run at round 2's commit (`carryOf`,
  `resolvedOf`), never trusted from a manifest. `false` when any of them
  still fails; `null` when one neither passes nor fails, or the fact could
  not be read. A rehearsal reads it the same way — the bench's own checkout
  holds every round's commit.
- **The `loops:` block**, one line per loop (`loopsOf`), off its rows:
  `rounds_run`, `accepted_at_round`, `round2_coverage`,
  `round2_wall_min`, `r1_resolved`.
- **`loop_round2_coverage`** = Σhits/Σkey over the round-2 rows. The loop's
  own measure is round 2 ALONE, because the lane's `coverage` blends both
  rounds into one ratio. `null` — printed `n/a`, never a vacuous pass — when
  no loop reached round 2. It is gated (`b ≥ a`); `loop_round2_wall_p50` is
  watched.
- A loop key is replayed history: its `extra` is `unkeyed`, never a false
  positive, exactly as for a history case (ADR 0018 §History keys).

### One repo, grown a round at a time

- `materializeLoop` gives the reviewers round 1's ancestry on `r1` and the
  trunk on `master`. `advanceLoop` moves that ONE repo to round n's head
  before round n is levied: the round's ancestry arrives as a bundle that is
  fetched and deleted, so nothing is left to fetch from and no round's
  reviewers can show a later round's bytes — the fix included. This is the
  loop's form of ADR 0018 §Isolation.
- The head is checked out as a NAMED branch (`r<n>`), not a detached head:
  the merge arm needs a named branch as its witness on an accept.
- Same repo path, descending heads. The door (`verdictsForBranch` in
  `src/doors/ship.ts`, its `onBranch`) counts an earlier round's verdict as a
  prior of a later one only when the earlier head is on the later head's
  history and not on the trunk's own. The loop depends on it: round 2 must
  be levied where round 1 was.
- `runLoop` runs the rounds in sequence with the levy injected, so the lane
  can drive it with no agent: advance → read `r1_resolved` (from round 2 on)
  → levy → score. The first `accept` ends the loop; a round with no verdict
  is not an accept. So no row ever follows an accepted one, which is what
  `accepted_at_round` reads.
- `r1_resolved` is read BEFORE round 2 is levied: by then the repo holds
  round 2's commit. An unreadable fact is not a measured one — `live` logs
  it, records `null`, and still runs round 2.

### What `check --all` proves for a loop

- Each round on its own head: its keys fail there and pass on the reference,
  and the key is hidden at every ref that round's reviewers can show.
- The repo is the one `live` hands out, walked round by round (`checkLoop`):
  each round's world holds the heads up to its own and no later one, round
  n's head descends from round n−1's (or the door would not count round n−1
  as a prior), and the reference is not reachable.
- A round-1 key that still FAILS on round 2's head must be keyed again in
  round 2 — a still-present defect must be counted. One that neither passes
  nor fails there is a violation: the loop cannot say whether the fix
  resolved it.

### Older results

- `Result.loops` is optional, and the two loop columns are absent from a
  result written before the loop cases. `compareResults` normalizes such a
  side to `null`, so it reads `n/a` and never a vacuous pass.
- A loop that accepted at round 1 scored a different case set from one that
  ran both rounds. `compare` refuses the pair like any other mismatch.

### The gate's sentence

- The PASS sentence is drawn from the gated list (`PROSE`, `PASS_LINE`), not
  spelled by hand: it cannot name fewer columns than the table gates. This
  amends ADR 0018 §The gate (`compare`), which says four columns are gated —
  there are five.

## Why

- Every case was ONE review pass, so a change to how round 2 reads a fix
  could not be scored before it landed. The first loop replays a real PR's
  two rounds, which needs no fixer and no new agent: the fix is history.
- Keyed per round because the old rail proved different defects at each
  head: one at round 1, two more at round 2 that the fix left behind or
  introduced. One key list for both rounds would score a round-2 finding as
  a hit at round 1, where nothing had yet been fixed.
- `r1_resolved` off the bytes because a manifest's claim is not a
  measurement. The fix commit's own message says its repro was adopted
  verbatim with the assertion intact — the tests, not the message, say
  whether the defect is gone.
- One repo because the door's prior-round memory is keyed on the repo path.
  Two repos would make round 2 a first round, and the thing under test — how
  round 2 reads given round 1 — would never be exercised.
- Round 2 alone because a rail can look unchanged on the blended ratio while
  catching less at round 2; the dedicated gated column makes that REGRESS by
  name.
- The sentence is drawn from the list because a sentence spelled by hand is
  a second copy of the gated list that nothing checks. That is how the fifth
  column came to be gated without being named.

## Consequences

- The pool hash changes by design — a new case directory is new bytes under
  `cases/`. A lane scored before this case is not comparable with one scored
  after it; a `before` lane for any rail change is re-run on the new pool.
- `l1-prompted-stamp`'s round 2 is `h2-prompted-stamp`'s head and verdict,
  and the rehearsal reuses h2's canned verdict for it. That one real round
  carries two rows in every lane aggregate, and double weight on holdout.
- A loop scores round 2 given THAT fix. A different fixer writes a different
  round 2; the case does not measure convergence.
- A rehearsal's loop rounds are canned. They prove the two-round chain and
  the scorer, never how a rail behaves on round 2; only `r1_resolved` is
  live fact there.
- A loop is exactly two rounds, and `loadCases` reads no `expect` for one.
- The code carries no pointer back to this ADR: the comment budget (ADR
  0018) is full after its diet, seven lines of seven across the bench files.
  The rules above name the function that holds each one, and the README's
  loop section points here.
