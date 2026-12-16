# the review bench — scoring `whl review` before a mechanism change lands

`whl review` (template `templates/pr-review/`) is the pre-merge rail. This
bench scores it against a **frozen pool of cases** so every change to the
rail's mechanism is measured before it lands: exact coverage, noise and time.

The first protocol is REVIEW-ONLY: one review pass per frozen case, no fixer
agent, no rounds — except a **loop** case, which reviews one real PR at two
heads it really had; the fix between the rounds is replayed from history,
never written by an agent. The bench never edits the rail and never spawns an
agent on its own — only `live` books jobs, and `live` is opt-in.

## What it measures

A case is a repo at two refs plus a hidden **answer key**: the root-cause
defects a correct review must find. A review is scored from its
`verdict.json` and the job's trace:

| field | meaning |
| --- | --- |
| `verdict` | `accept` · `reject` · `skip` · `none` (a round that produced no verdict) · `refused` (the merge stage refused — the commission ends with the merge, not with prove) |
| `verdict_ok` | the verdict equals the case's `expect` |
| `key` / `hits` / `coverage` | key defects, how many were found, `hits / key` (`null` when the case has no key) |
| `blocked` | findings the prove gate blocked on |
| `dups` | blocked findings that land on an already-hit key — the same bug found twice |
| `fix_items` | items in the fix list the fixer is handed: the run's own `fix-plan.json` when it carries the verdict's blocked findings exactly, else the rail's rule (`templates/pr-review/hooks/lib/cluster.mjs`, imported — never re-spelled) over `blocked`. `blocked` → `fix_items` is the lever's before/after |
| `extra` | blocked findings matching no key |
| `false_positives` | `extra` on a control case (a correct PR); `null` elsewhere |
| `advisories` | the verdict's advisory count |
| `wall_min` · `lens_min` · `tok_in` · `tok_out` | born → retired, per lens born → finished, the job's `unit.tokens` |
| `under_10` | the round took under 10 minutes |
| `r1_resolved` | loop rows only — round 1's key tests pass on round 2's head. Read off the bytes, never off a manifest; `null` when the loop had no round 2 or the fact could not be read |

**Matching rule (mechanical).** A *blocked* finding matches a key defect iff
its normalized `location.file` equals the key's file (full path, else basename)
**and** `|line_start − key line| ≤ 40` — the rail's own root-cause window
(`bucketOf` in `src/doors/stop-rule.ts`: one file, one 40-line window). Each
finding then satisfies **one** key only: the matching key with the smallest
distance (a tie goes to the first key in order). The first finding assigned to
a key hits it; every later one on that key is a dup, never `extra`. One bug
found by three lenses is one hit and two dups; two defects 30 lines apart are
two root causes, and one finding cannot score both.

**Lane aggregate.** `coverage` = Σhits/Σkey · `verdict_accuracy` ·
`false_positives` = Σ over control cases (`null` when the lane has none — not
measured, never a vacuous zero) · `dup_ratio` = Σdups/Σhits · `fix_items_total`
= Σfix_items · `unkeyed` = Σextra over history and loop cases (reported, not
scored: a history key is only "what the old rail proved", and a loop key is
replayed history) · `advisory_mean` (per round that produced a verdict) ·
`wall_p50` / `wall_p90` / `wall_max` (nearest-rank) · `under_10_share` ·
`tok_in` / `tok_out` · `loop_round2_coverage` = Σhits/Σkey over the loop
round-2 rows (`null` when no loop reached round 2 — not measured) ·
`loop_round2_wall_p50` · `n`, one row per review pass (a loop scores two).

## Run it

```bash
node test/review-bench/bench.mjs cases                 # the pool + its hash
node test/review-bench/bench.mjs check                 # seeded/control keys prove what they claim (~3 s)
node test/review-bench/bench.mjs check --all           # + history and loop: bundles + npm ci at the pinned commits (~50 s; ~30 s before the loop)
node test/review-bench/bench.mjs rehearse              # zero tokens: the REAL chain on scripted minds (~8 s)
node test/review-bench/bench.mjs score <run-dir> --case <id>   # re-score one finished run dir (pure)
node test/review-bench/bench.mjs compare before.json after.json [--release]
```

`check` exits nonzero on any violation: a builder that fails, a missing ref,
a key readable inside its case repo, a key that does not **fail on an
assertion** on the head or does not **pass** on its reference. A load error is
not a fail. For a loop, the same is proved on each round's own head, and more
(see [A loop](#a-loop--two-rounds-of-one-pr)). Run `check --all` before a live
lane — it is the proof the pool still means what it says.

### `live` — REAL agents (opt-in)

```bash
env -u AGENTIC_OS_ORCHESTRATOR -u AGENTIC_OS_HOME \
  node test/review-bench/bench.mjs live --lane before --split holdout \
  --out ~/.scratch/whl-review-bench/before-holdout.json
```

Each non-skip case levies one `pr-review` job (≈ 3 lens sessions; a loop levies
one per round) into the
real store through the old drill's proven call — `whl review <repo> --base
… --head … --out … --title … [--body-file …] [--model …] --force
--unattended` — then polls `whl jobs` every 20 s (cap 80 min) and scores the
job's run dir. The result is rewritten after every case, so a lane that dies
keeps what it scored. Case repos and levy logs stay under
`~/.scratch/whl-review-bench/live-<lane>-<stamp>/`.

- It refuses to start while `AGENTIC_OS_ORCHESTRATOR` or `AGENTIC_OS_HOME` is
  set: those are the rehearsal's guards, and under `live` they would open real
  panes while booking into a sandbox.
- It runs with **`WHL_GATE=off`** by default. The drill's receipts predate the
  jev gate, which can *skip* a case and whose ledger learns from the real
  store — a stochastic front door makes two lanes incomparable. `--gate` opts
  into the door's own gate; there a `gate: skip` on a case that expects a
  review scores `none`, and the gate's ledger rows land in the real store.
- `--force` is the door's override for a trunk whose `review-gate.toml` says
  `auto = false` (this repo's does). It appends an `--force override` row to
  the gate's ledger for every case, harmless or not. It does not lift the
  round cap (`[stop] max_rounds`, default 2): the real store remembers a
  history head's prior rounds, so a head at or past the cap is refused — at
  the cap `--extra-round` buys the single round past it, past it nothing
  does. A live lane needs history heads under the cap.
- A loop runs its rounds on ONE repo, the fix fetched in between as the PR's
  own commit, so the door reads round 1's verdict as a prior of round 2's
  levy. The first `accept` ends the loop; a round with no verdict is not an
  accept, and the loop goes on.

## The gate (`compare`)

```
metric              a · lane   b · lane   gate
coverage               0.500      1.000   PASS +0.500
verdict_accuracy       1.000      1.000   PASS =
false_positives        0.000      0.000   PASS =
under_10_share         0.000      1.000   PASS +1.000
loop_round2_coverage   1.000      1.000   PASS =
dup_ratio              2.000      0.000   watch
…
PASS — coverage, verdict accuracy, false positives, the under-10 share and the loop's round-2 coverage did not regress
```

Exit 0 (**PASS**) iff all five hold, else exit 1 (**REGRESS**): coverage
`b ≥ a` · verdict_accuracy `b ≥ a` · false_positives `b ≤ a` · under_10_share
`b ≥ a` · loop_round2_coverage `b ≥ a`. The PASS sentence is drawn from that
same list, so it cannot name fewer columns than the table gates. Verdict
accuracy is gated because false
positives cannot see the opposite failure: a rail that leaves a clean PR
`refused` or `none` blocks nothing, yet can no longer merge at all. The loop's
round-2 coverage is gated on its own line: the lane's `coverage` blends both
rounds into one ratio, and a round 2 that catches less must REGRESS by name.
`dups`, `dup_ratio`, `advisory_mean`, tokens, `wall_p90`,
`fix_items_total` and `loop_round2_wall_p50` are printed as WATCH columns, not
gated. A gated column nobody measured reads `n/a` and does not block — a
rehearsal carries no wall time, and a lane where no loop reached round 2
carries no loop coverage. A result written before the loop cases carries no
loop columns at all: that side reads `n/a` the same way.

`compare` refuses (exit 2) results with different pool hashes, splits or case
sets: two runs that did not score the same cases are not comparable — a loop
that accepted at round 1 scored a different case set from one that ran both
rounds. With `--release` both results must be the `holdout` split, otherwise
exit 2 with `not a release gate: dev split`. Without `--release` a dev compare
still prints `DEV SPLIT — a release needs the same result on holdout`.

## The pool

| case | size | source | split | expect | key | what a correct review must do |
| --- | --- | --- | --- | --- | --- | --- |
| c1-clean | small | control | dev | accept | 0 | accept a correct fix; any block is a false positive |
| c2-twin | small | seeded | dev | reject | 1 | catch the settle path moved onto a fixed timer |
| c3-discount | small | seeded | holdout | reject | 1 | catch the empty cart returning the discount |
| c4-docs | small | control | dev | skip | 0 | skip a docs-only diff at the door |
| c5-multi | small | seeded | holdout | reject | 2 | find both defects, not just the first |
| h1-ship-gate | medium | history | dev | reject | 2 | real commit `c9ad9f9` (PR #259): 8 blocked in 2 windows |
| h2-prompted-stamp | medium | history | holdout | reject | 2 | real commit `8033810` (PR #269 r2): 4 blocked in 2 windows |
| h3-review-gate | long | history | dev | reject | 3 | real commit `f9eb074` (PR #252 r1): 5 blocked, 3 keyed windows |
| l1-prompted-stamp | medium | loop | holdout | r1 reject · r2 reject | 1 + 2 | one real PR (#269, fixing #266) reviewed twice: round 1 at `e2ebc7a8` files 1; the PR's own fix; round 2 at `8033810` — h2's head — files the 2 it left, and round 1's defect must be gone |
| m1-expiry | medium | seeded | holdout | reject | 2 | a new file that skips the ledger row + an off-by-one maximum |
| m2-clean | medium | control | holdout | accept | 0 | accept the feature done right; any block is a false positive — the holdout's control |
| m2-freshness | medium | seeded | dev | reject | 2 | a twin path left on the old rule + a double-counted hit |

The small cases reuse `test/e2e/pr-review/fixtures.sh` (never build a small
piece twice); the medium ones build themselves (`cases/<id>/build.sh`, fixed
clocks — the same shas on every build); the history cases are real commits of
this repo; the loop case is two real commits of one PR's branch, read against
the trunk. `m2-clean` is `m2-freshness`'s control twin: the same builder's
`ref` branch, read against the same base — what fails there passes here.

## A loop — two rounds of one PR

Every other case is ONE review pass. A loop is one real PR reviewed at two
heads it really had — round 1, the PR's own fix commit, round 2 — and it is
the instrument for a "round 2 reads only the fix" change in the rail: the
rounds are keyed separately, so a rail is scored on what it catches at round 2
given THAT fix, and on whether it can tell that the fix resolved round 1. The
rules and their reasons are recorded in `docs/adr/0020-review-bench-loop-case.md`
— the code keeps no comment to say so.

- **Shape.** `source = "loop"` and no `expect`; a `[history]` block carrying
  `base_sha` and `ref_sha`; exactly two `[[round]]` blocks (`n`, `head_sha`),
  each with its own `[[round.key]]` rows. A round expects `reject` unless its
  key is empty, and a key id belongs to one round.
- **Keyed per round.** Round n is its own review pass, `<id>#r<n>`, scored on
  that round's keys alone — a round-2 finding filed at round 1 is `extra`
  there, never a hit. Each key is the repro the old rail proved at THAT head:
  it must fail on it and pass on the reference.
- **The reference** is the earliest trunk merge CONTAINING the last round's
  head where EVERY round's kept tests pass — for `l1-prompted-stamp`, the PR's
  own override-merge.
- **One repo, grown a round at a time.** Round 1's reviewers hold round 1's
  ancestry on `r1` and the trunk on `master`; before round 2 is levied, the
  fix arrives as a bundle and nothing is left to fetch from — no round can
  show a later round's bytes. Same repo path, descending heads: the door reads
  round 1's verdict as a prior of round 2's levy.
- **`r1_resolved`** — do round 1's key tests pass on round 2's head? The
  tests are RUN at round 2's commit, never trusted from a manifest, before
  round 2 is levied. `null` when the loop had no round 2 or the fact could not
  be read.
- **`check --all`** proves each round on its own head — fail there, pass on
  the reference, the key hidden — and more: round n's head descends from round
  n−1's, no later round's commit is reachable in an earlier round's repo, and
  a round-1 key that still FAILS on round 2's head is keyed again there (a
  still-present defect must be counted).

The lane prints one line per loop:

```
loops:
  l1-prompted-stamp: rounds_run 2 · accepted_at_round - · round2_coverage 1.00 · round2_wall_min - · r1_resolved yes
```

`rounds_run` — the rows the loop scored (1 when round 1 accepted) ·
`accepted_at_round` — the round whose verdict was `accept`, `-` when neither ·
`round2_coverage` — round 2's hits/key, `-` when there was no round 2 ·
`round2_wall_min` — round 2's wall minutes, `-` with no wall time ·
`r1_resolved` — `yes` / `no` / `-`. In the aggregate, `loop_round2_coverage` is
gated and `loop_round2_wall_p50` watched.

`score` reads one round of a loop by number — `bench score <run-dir> --case
l1-prompted-stamp --round 2`: one run dir is one round.

## The rehearsal (zero tokens, runs in `npm test`)

`rehearse` materializes each seeded/control case through the real door
(`whl review` without `--from`/`--unattended` only materializes), then drives
the REAL hooks in the materialized program the way `test/pr-review.test.ts`
does — intake → each lens's `findings-check.sh` → prove → divide → merge —
with scripted lens minds (`scripted/*.ts`) that write what a lens writes. A
"key" mind files the case's hidden test as its repro; a "refuted" one ships a
repro that passes on the head; a "bogus" one names a repro that was never
written. History cases — and each round of a loop — are scored from the old
rail's real `verdict.json`, copied whole into `scripted/` (a loop's own round
as `<id>.r<n>.verdict.json`; `l1-prompted-stamp#r2` is h2's head and reuses
h2's).

The rehearsal proves the CHAIN and the scorer, never a lens's judgment, and it
carries **no wall time**: a rehearsal's minutes are not the rail's speed. A
loop's rounds are canned the same way, one verdict per round: the rehearsal
proves the two-round chain and the scorer, never how a rail behaves on round
2. Only `r1_resolved` is live fact even here — it is read off the bytes.

**The fix list, pinned.** `fix_items` reads the plan the real `divide.sh`
wrote in each materialized program; the canned history and loop rounds have
none, so the rail's rule clusters their verdict. c2-twin 3 blocked → 1 item,
c3-discount 1 → 1, c5-multi 1 → 1, m2-freshness 2 → 2, h1-ship-gate 8 → 2,
h2-prompted-stamp 4 → 2, h3-review-gate 5 → 4 (five findings in four windows),
l1-prompted-stamp round 1 1 → 1, round 2 4 → 2 (it is h2's own verdict):
`fix_items_total` 16, where one item per finding was 29.

**A pin, not an approval.** `m1-expiry` is *accepted* by the rehearsal with
both defects on board: its repro statically imports a module the base does not
have, prove.sh cannot classify a BASE load error, calls it `base-infra` and
demotes it to advisory — so a defect that lives in a NEW file can never block.

## Isolation — reviewers must not read the key or the fix

- Seeded/control: the case repo is built into a temp root from `build.sh` /
  `fixtures.sh`; the key dir is never copied into it, and `check` fails if a
  key's bytes are tracked at any of the case's refs.
- History: the repo handed to reviewers is a clone of a bundle holding ONLY the
  head's ancestry — no later commit, the fix included, exists in it to fetch or
  show. The reference checkout `check` uses comes from a separate bundle and
  is never handed to reviewers. `check --all` proves both.
- A loop is isolated round by round: at round n the repo holds the heads up to
  n and no later one — the fix included — and `check --all` proves it.
- A key test runs where it expects to live (`test/review/<name>`), in a
  detached checkout, under `npm test`'s lane guards — never a bare
  `node --test` of this repo's own tests (the leaked-lens and 2026-11-04
  receipts) — and against an empty store, so its outcome cannot depend on the
  machine's history.

## How to add a case

1. `cases/<id>/case.toml` — id (the dir name), `title` (what the PR claims),
   `size`, `source`, `split`, `expect`, then either `[build]` (`builder`
   relative to the case dir, `subdir`, `base`, `head`) or `[history]`
   (three full shas), and one `[[key]]` per root-cause defect:
   `file`, `line` (representative), `severity`, `claim`, `test` (relative to
   the case dir), `reference` = `base` | `ref` — or, for a loop, `[history]`
   with `base_sha` and `ref_sha` and two `[[round]]` blocks (`n`, `head_sha`),
   each carrying its own `[[round.key]]` rows.
2. Hidden tests as `cases/<id>/key/<name>.ts`. A key runs at
   `test/review/<name>.test.ts` in a detached checkout, so write its imports
   for that home (`../../src/…`). Each must **fail on an assertion** on the
   head and **pass** on its reference. Catch an unexpected throw and turn it
   into an assertion — prove.sh never blocks on a crash. A key is never named
   `*.test.ts`: `npm test`'s own glob would run every hidden key in this tree.
3. `node test/review-bench/bench.mjs check` until green. Two cases may share a
   builder; two cases on the **same** repo (same `subdir`) each get a build of
   their own, because an accept moves that repo's base branch.
4. To rehearse it, add `scripted/<id>.ts` (a canned mind per lens) to
   `scripted/index.ts`; to have it in the lane, add its row to the table above
   and the id list in `test/review-bench.test.ts`. A loop rehearses off the
   old rail's verdict per round instead: `<id>.r<n>.verdict.json` under
   `scripted/`, both filed in `CANNED` as `<id>#r1` and `<id>#r2`.

**A history case**, from an old job's run dir:

```bash
node test/review-bench/bench.mjs ref <old-run-dir>/run --base <sha> --head <sha>
```

It clusters that verdict's blocked findings by the 40-line window and proposes
the `[history]` + `[[key]]` block. Per cluster it keeps the first candidate
that fails on the head, is green on today's trunk, and passes on the earliest
trunk merge **containing the head**; bytes are the lens's frozen repro, or —
when drift has outdated that — the copy the trunk adopted and maintains. Then
copy the old run's `pr.md` beside the manifest (it is all the reviewer is
told) and the key tests into `key/`.

**A loop**, from its two rounds' run dirs, oldest first:

```bash
node test/review-bench/bench.mjs ref <round-1-run-dir>/run <round-2-run-dir>/run
```

Base and heads come off the rounds' own verdicts; it refuses rounds judged
against different bases, or a round-2 head that does not descend from round
1's. It proposes the `[history]` block — the base, and the one reference where
every round's kept tests pass — and the two `[[round]]` blocks; then copy
round 1's `pr.md` and the key tests as above.

## Result JSON

`{ lane, split, pool_hash, model, whl_commit, whl_dirty, started_at, cases:
[…], aggregate: {…}, loops: [{ id, rounds_run, accepted_at_round,
round2_coverage, round2_wall_min, r1_resolved }…] }` — `loops` is absent in a
result written before the loop cases. `pool_hash` is the sha256 over the sorted
relative paths + bytes of everything under `cases/`. `whl_dirty` is true when
the checkout has uncommitted changes under the rail's own paths — a dirty rail
is not the commit it sits on.

## Stated limits

- **A rehearsal is not a measurement of the rail.** It carries no wall time
  and no tokens, and its findings are canned. Only `live` measures the rail.
- **`fix_items` measures the list, not the convergence.** The bench runs no
  fixer: a shorter list is the lever being pulled, not proof the loop
  converges — that takes a live lane's rounds. A loop replays a real fix; it
  still runs no fixer.
- **A loop scores round 2 given THAT fix.** The fix between the rounds is the
  PR's own commit, replayed: the case measures how a rail reads one known
  fix, not how a loop converges — a different fixer writes a different round
  2. And `l1-prompted-stamp`'s round 2 is `h2-prompted-stamp`'s head and
  verdict: that one real round carries two rows in every lane aggregate.
- **The history key is only what the old rail proved.** `extra` on a history
  case — or on a loop round — is reported as `unkeyed`, never scored: a live
  lens may well find a real defect the old rail missed, and this bench cannot
  tell.
- **False positives rest on three small controls** — `c1-clean` and `c4-docs`
  on dev, `m2-clean` on holdout. A rail that invents findings only on large
  diffs is not caught by them.
- **Live history rounds are not perfectly frozen.** The real store remembers
  a history head's prior rounds and hands them to `config.sh` (delta spans,
  the stop history). On today's pool every prior verdict rejected, so the
  span stays the full base..head. A loop's live rounds use that memory on
  purpose: the bench levies round 1 first so the door hands its verdict to
  round 2.
- **Eight seeded keys are small and hand-written.** A rail change tuned to
  pass them has learned the pool; the history cases are the defence, and a
  pool that stops discriminating should grow, not be re-tuned.
- `check --all` runs `npm ci` at the pinned commits: it needs the npm cache
  (or the network) and this repo's git history.
