# ADR 0018 — the review bench: what it measures and the rules it keeps

Date: 2026-12-10 · Bench: PR #302 · Decision records moved here from the
code's comments by the comment diet; the code keeps one-line pointers back.

## Context

`whl review` (template `templates/pr-review/`) is the pre-merge rail. The
bench (`test/review-bench/`) scores that rail against a frozen pool of
cases, so a change to its MECHANISM is measured before it lands.
`test/review-bench/README.md` carries the protocol — how to run it, how to
add a case, the stated limits. This ADR carries the *why*: the rules that
were, until 2026-12-10, written as prose comments inside `bench.ts`, its
scripted minds and its lane. Nothing here is new behaviour; every section
records a decision the code already makes.

## Decision

### A case and its score

A case is a repo at two refs plus a hidden answer key: the root-cause
defects a correct review must find. A round is scored from its
`verdict.json` and the job's trace.

- **The commission ends with the MERGE, not the verdict.** `merge.sh`
  appends one outcome marker per run to `data/review/merge.json`; the
  newest overrides what prove wrote — a merge stage that refused is
  `refused` even when prove said accept. `merge.sh` exits 0 when it
  accepted and merged, 1 when it rejected or refused.
- **Timing is the job's own trace** (`<sessions>/<sid>/jobs/<jid>/
  events.tsv`, `jobTracePath` in `src/adapters/trace.ts`). Wall time is
  `job.born` → the last `job.retired`. A lens's minutes run from the
  first birth of its worker pane to that lens's LAST `unit.finished` — a
  retry re-settles. Tokens are `unit.tokens`, cumulative per unit, so the
  last row per unit wins.
- **The lens roster** is the door's handoff (`data/review/lenses.txt`)
  when the run carries one. An older run, from before that handoff
  existed, is read the way the door derives it: smol-toml over the staged
  `workflow.toml`, never a text grep.
- **`whl_dirty`.** The rail is under test in a worktree BEFORE it lands: a
  dirty rail is not the commit it sits on, so the result says so.
- **Pool identity.** `pool_hash` is the sha256 over the sorted relative
  paths and bytes of everything under `cases/`. Two results with different
  hashes did not score the same cases, so `compare` refuses them (as it
  refuses different splits and different case sets).
- The bench never edits the rail, and it reads the repo's own trace reader
  and TOML parser rather than re-spelling either: a hand-rolled reader is
  how the rail once lost a whole lens order (intake.sh's "one reader"
  receipt).

### The matching rule

A **blocked** finding hits a key defect iff it is on the same file —
normalized full path, else basename — and within 40 lines of the key's
representative line.

- File identity is prove.sh's `normFile` (path-normalized, leading `./`
  stripped): the rail's own normalization, never byte-exact.
- The 40 is the stop rule's root-cause window size (`bucketOf` in
  `src/doors/stop-rule.ts`: one file, `floor(line / 40)`). The bench uses
  the size, not the bucket: it measures distance from the key's line
  rather than membership in an aligned window.
- **One finding satisfies at most ONE key**: the matching key with the
  smallest distance, a tie going to the first key in order. Two defects 30
  lines apart are two root causes; before this rule one finding sitting
  inside both windows scored coverage 2/2.
- **The first finding assigned to a key hits it; every later one on that
  key is a dup, never extra**, whatever order the lenses filed them in.
  One bug found by three lenses is one hit and two dups.

### The lane aggregate

- `coverage` = Σhits / Σkey. `false_positives` = Σextra over the control
  cases — **null when the lane has no control**: not measured, never a
  vacuous zero.
- `advisory_mean` is per REVIEW: a skip or a verdict-less round has no
  advisories to average in.
- Wall percentiles are nearest-rank (sort, take `ceil(p·n)`): honest on
  small lanes — no interpolated minute that no case ever took.

### The fix list, as the bench measures it

`fix_items` is what the fixer is handed: the plan the round wrote, else
what the rail's own rule makes of the verdict. The bench imports that
rule (`templates/pr-review/hooks/lib/cluster.mjs`) and never re-spells it.

- The round's own fix plan counts only when it carries this verdict's
  blocked findings exactly. A plan another round left behind, or an
  unreadable one, does not speak for this round.
- With no plan — a round from before the fix list, or one divide never
  reached — the rule answers, never a re-spelling.
- When the plan does carry the verdict's findings exactly, its length
  wins over the rule.
- One bug filed three times, in three spellings of one file, is ONE item
  under the rule; two defects in two files are two items; a verdict-less
  round has none.
- `h3-review-gate` yields FOUR items, one per window (its `case.toml`:
  "5 blocked, 4 windows"): the unkeyed `questions-2` is a root cause of
  its own.
- `fix_items_total` is a watch column — a longer fix list alone never
  fails the gate — and prints as a count ("2", never "2.000"), like the
  other whole-number columns.

### The gate (`compare`)

Four columns are gated: **coverage, verdict accuracy, false positives and
the under-10 share**. Coverage, accuracy and the under-10 share must not
fall; false positives must not rise.

Verdict accuracy is gated because false positives cannot see the opposite
failure: a rail that leaves a clean PR `refused` or `none` blocks nothing
(zero false positives) yet can no longer merge at all. An un-gated accuracy
let exactly that lane PASS. A gated column nobody measured reads `n/a` and
does not block — a rehearsal carries no wall time.

The rest are watch-only — printed beside the gate, never blocking —
because no tolerance has been calibrated for them on this pool yet (the
README's "not gated yet"): `dups`, `dup_ratio` and `advisory_mean` are
noise readings, tokens and `wall_p90` are cost a mechanism change may
legitimately trade against coverage, and `unkeyed` is not a defect count
at all (see history keys). They are reported so the trade is readable, and
promoted to the gate once a baseline exists.

### Isolation — reviewers must not read the key or the fix

- **Seeded and control cases** are built from `build.sh` / `fixtures.sh`
  into a temp root; the key dir is never copied in, and `check` fails if a
  key's bytes are tracked at any of the case's refs.
- **One builder run serves every case on a different subdir.** Two cases
  on the SAME repo each get a build of their own, because an accept MOVES
  that repo's base branch and the sibling's head would then no longer be
  ahead of it (m2-freshness and its control twin m2-clean).
- **History cases travel as a bundle of ancestry.** The repo handed to
  reviewers is a clone of a bundle holding ONLY the head's ancestry: no
  later commit — the fix included — exists in it to fetch or show. Git
  refuses a ref-less bundle, and a temp ref in the bench's own repo would
  show in every sibling worktree, so each bundle is cut from a throwaway
  `--shared` clone, the one place a private ref is free. The reference
  checkout comes from a separate bundle and is never handed to reviewers;
  `check --all` proves both.
- **A reference that does not CONTAIN the head cannot show the head's
  defects fixed** — it clears the keys by the change's absence. `check`
  rejects one.
- **A key test runs in a detached checkout** of one sha, the way prove.sh
  materializes a side — never in the case repo's own working tree, where a
  stray key file is a leak every reviewer can read. It runs where it
  expects to live (`test/review/<name>.test.ts`) so its relative imports
  resolve exactly as a lens's repro would. A key is therefore never named
  `*.test.ts` inside the bench: the lane's own glob would run every hidden
  key in this tree.
- **Keys run under `npm test`'s lane guards, never a bare
  `node --test`.** A history key is this repo's own test at an old commit,
  and bare it skips the teardown — one that drives a door could levy a
  REAL workflow or leave a detached watcher (the leaked-lens and
  2026-11-04 receipts). The stub and the sweep file are the bench
  checkout's: the old heads predate the sweep file, and the contract is
  unchanged.
- Keys run against an empty store, with the stub orchestrator: a key's
  outcome never depends on this machine's history, and a test that drives
  a door never books a real workflow.
- A checkout with a `package.json` gets its deps first (`npm ci`), as the
  rail does in intake.sh. A scan rides one shared clone and re-runs `npm
  ci` only when the lockfile moved. Key bytes are read as bytes: a test
  file read off a commit must stay byte-identical to the one a lens froze.
- **Outcome classification mirrors prove.sh's `runRepro`.** "Fails" means
  nonzero WITH an `AssertionError` — a load error is not a fail, a crash
  is not a proven fact, a killed run is infra. This is the schema's
  contract: only an assertion is a proven fact.

### A rehearsal proves the chain, never the rail

`rehearse` drives the REAL hooks in the materialized program — intake, then
per lens a scripted mind and `findings-check.sh`, then prove, divide and
merge — the way `test/pr-review.test.ts` drives them.

- A scripted mind files what a lens files: `findings.jsonl` in SCHEMA.md's
  shape, the `coverage.md` receipt `findings-check.sh` demands, and its
  repro tests under `data/review/head/test/review/`. It files with none of
  the judgment.
- **A rehearsal carries no wall time and no tokens, and its findings are
  canned.** Its minutes are not the rail's speed and its score is not the
  rail's judgment. Only `live` measures the rail.
- The door is called WITHOUT `--from`/`--unattended`, which only
  materializes and prints a receipt. A docs-only diff prints a skip
  receipt and materializes nothing.
- The rehearsal's guards: an empty store, the stub orchestrator (a
  materialize-only drive must never book a real workflow — the leaked-lens
  receipt), and `WHL_GATE=off`, because the jev gate is a model call that
  ledgers into the store's review history.
- `peek` lets the test lane read a program's own receipts (`ledger.jsonl`)
  before the temp root goes away: the rehearsal's artifacts exist only
  inside that call.
- History cases are scored from the old rail's real `verdict.json`, copied
  whole into `scripted/` and never edited. The rehearsal does not re-run a
  thirty-minute round to score one.
- Two shell facts the bench depends on. `NODE_TEST_CONTEXT` must not ride
  down to a child: under `npm test` it turns a child `node --test` into
  "run() called recursively" and the files are SKIPPED. And no pipe may
  stay open under a levy: a detached runner holding one would hang the
  call until the job ends, so a levy's output goes to a file.

### The pinned prove-gate hole

**`m1-expiry` is ACCEPTED by the rehearsal with both defects on board. This
is a pin, not an approval.**

Its repro statically imports `src/expiry.ts`, a module the base does not
have. prove.sh cannot classify a BASE load error: it calls it
`base-infra` and demotes it to advisory (the base-infra arm of
`templates/pr-review/hooks/prove.sh`). So a defect that lives in a NEW file
can never block. The pin asserts `base-infra` first — the repro must fail
to LOAD on base for the pin to mean anything — then the accept, a
`verdict_ok` of false, and zero hits. A fix to the gate turns this test
red; that red is the fix arriving, and the test must then state the real
expectation.

Two outcomes a key can produce are worth naming here because the tests
read them off the ledger. `introduced`: fails on head, passes on base.
`incomplete-fix`: fails on base too AND the diff touches the file — the
change is implicated (the twin-path class), and the cleaner key passes on
the pre-PR code.

### History keys are the old rail's proven clusters

A history case is a real commit of this repo. **Its key is only what the
old rail proved there**, and nothing more: `extra` on a history case is
reported as `unkeyed`, never scored, because a live lens may well find a
real defect the old rail missed and the bench cannot tell the difference.

`bench ref` adopts a history case from an old run dir:

- Blocked findings are clustered by the 40-line window (one file, the
  window anchored on its smallest line) and the clusters keep the
  verdict's own order.
- **One key per cluster**: the first candidate that FAILS on the head, is
  GREEN on today's trunk — the living proof the defect is fixed and STAYS
  fixed — and passes on the earliest trunk merge CONTAINING the head.
- **Bytes: the lens's frozen repro first; when drift has outdated that,
  the copy the trunk adopted and maintains.** Receipt from h1-ship-gate, at
  adoption: all seven frozen repros of its largest cluster failed on the
  then-trunk, and five of their maintained copies were sound keys. A run
  from before the teardown saved repros has none frozen.
- Candidates are tried `introduced` before `incomplete-fix` — it passes on
  the pre-PR code, the cleaner key — then in the verdict's order.
- **Only a trunk commit that CONTAINS the head can show the head's defects
  fixed.** An earlier merge passes the keys because the change is simply
  absent (h1's PR reached the trunk by an override-merge two days after
  its head). `ref_sha` is the earliest containing merge where EVERY kept
  test passes.
- The reviewer is told exactly the old `pr.md`, once. intake.sh rebuilds
  its header (title, shas, file list) from the same shas, so only the
  author's body rides as `--body-file`.

### `live`

- **`live` refuses to start while `AGENTIC_OS_ORCHESTRATOR` or
  `AGENTIC_OS_HOME` is set.** The stub and an isolated home are the
  rehearsal's guards; under live they would silently book nothing (or book
  into a sandbox) while real panes opened. The guard is its own exported
  function so the lane can pin it WITHOUT ever calling live.
- **The call is the old drill's proven one, with `WHL_GATE=off` by
  default.** The drill's receipts predate the jev gate, which can SKIP a
  case and whose ledger learns from the real store: a stochastic front
  door makes two lanes incomparable. `--gate` opts in.
- Case repos live under scratch, NOT a tracked tmp: a live case repo
  outlives the levy that reads it. The result file is rewritten after
  EVERY case, so a lane that dies keeps what it scored.
- It polls every 20 seconds, 240 times at most: the 80-minute cap.

## Consequences

- The bench's code carries no prose. Seven one-line pointers name this ADR
  where a reader would otherwise be misled: the `NODE_TEST_CONTEXT` filter,
  the matching rule, the gate columns, the bundle cut and the lane guards
  in `bench.ts`, and the m1-expiry pin in `scripted/m1-expiry.ts` and its
  test. `test/comment-budget.test.ts` holds the count at seven
  (`test/review-bench/comment-budget.json`); `skills/delete-comment/` is
  how another section gets the same diet.
- Four comments were excuses, not documentation. They are gone, and three
  issues say what each was standing in for: #303 (`ref` swallows every
  error of the maintained-repro read), #304 (the jev judge is disabled by
  a `WHL_JEV_BIN` path that does not exist), #305 (`live` polls the
  human-readable `whl jobs` table).
- Two comments had gone stale and are corrected above: a side's deps are
  intake.sh's step, not prove.sh's; the `coverage.md` receipt is
  `findings-check.sh`'s demand, not SCHEMA.md's.
- The limits in the README's "Stated limits" still bind: a rehearsal is
  not a measurement of the rail, the history key is only what the old rail
  proved, false positives rest on three small controls, and the eight
  seeded keys are small and hand-written — a rail tuned to pass them has
  learned the pool, and the history cases are the defence.
