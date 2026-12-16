# pr-review — the adversarial pre-merge rail

One command closes the PR→merge gap:

```
whl review <repo> --base main --head feat --from opencode:<sid>
```

The review is a **whl program** (this template, materialized by the
door): fresh reviewer minds hunt aggressively, then every blocking
finding must survive a mechanical proof. Acceptance merges; rejection
hands back ONE FIX LIST — the blocked findings grouped one item per
root cause.

The design distills what the strong teams converged on (research in
the session behind this template; receipts: Anthropic's /code-review
five-lens + rubric filter, Cursor Bugbot's parallel passes and
resolution-rate metric, OpenAI Codex's "introduced by this change" +
"provably affected" rules, Greptile's address-rate findings, obra's
fresh-context reviewer, Meta ACH's seeded mutants, Simon Willison's
"proven to work"): **give the reviewer a fresh context, let it hunt,
then throw away anything that cannot be verified.** whl adds the piece
they all want: a rail that RUNS a test and refuses to advance.

```
intake (gate)    resolve BASE/HEAD, two read-only checkouts, diff,
                 pr.md (claims WITHOUT the author transcript), one
                 shuffled hunk order per lens (order = attention)
lenses (fan-out) 4 fresh minds, one lens each:
                   principles (0.2) — invariants + twin paths + the
                                     repo's own direction docs
                   tests      (0.4) — adversarial test creation (write
                                     the test that would catch it)
                   momentum   (0.6) — the authoring trace cross-check
                                     + lifecycle/timing assumptions
                   questions  (0.8) — the fixed questionnaire
                 findings-check judges SHAPE while each lens lives
                 (one revise round); truth is not its job
prove (gate)     THE DECISION MODEL — a P0/P1 blocks only with a repro
                 that fails on HEAD twice (assert, not load-error) and
                 classifies against BASE:
                   fails HEAD, passes BASE           → introduced      BLOCK
                   fails both, diff touches the file → incomplete-fix  BLOCK
                   fails both, diff never touches it → pre-existing    advisory
                   load-error → bogus · one-of-two → flaky · passes → refuted
                  A round after a REJECT reads only the new bytes since
                  the rejecting head: every earlier blocked finding rides
                  forward as its own repro (data/review/prior/) and runs
                  on HEAD first — outside the prove cap, inside a 120s
                  carry budget —
                    passes → resolved · assertion fails → carried        BLOCK
                    cannot load or was killed → carry-unverified         BLOCK
                  and merge refuses an accept that still names one. When
                  the earlier repros are gone the round re-reads
                  everything and the receipt says why. A fresh finding
                  that lands on a carried finding's id takes the next
                  free one (its row keeps the lens's as `lens_id`) —
                  one id, one finding, for the fix list and the
                  overrule file.
divide (gate)   DETERMINISTIC broadcast (2026-11-05, the owner's ruling:
                the divider LLM is retired): a script sends EVERY blocked
                finding to EVERY source agent the authoring trace names
                (no trace -> feedback/author.md). No pane, no tokens, no
                deadline. Broadcast: every party gets every finding —
                one fixer reads it all anyway (the owner's receipt).
                The findings travel as ONE FIX LIST
                (data/review/fix-plan.json, hooks/lib/cluster.mjs): an
                item per root cause — the stop rule's bucket, one
                file + one 40-line window — worst first, carrying
                every finding it merged; verdict.json keeps each
                finding on its own.
merge (gate)     accept → MERGE_CMD (or local git --no-ff). reject →
                 exit 1: the chain fails HONESTLY, the wake says why.
                 The one deliberately cold verdict.
```

## Why this shape

- **Chain, not coworker** — members exchange messages, so a coworker
  reviewer would read the author's explanations: exactly the
  contamination fresh-context exists to prevent, and the sycophancy
  paper says follow-up rebuttals win too often.
- **The decision model is mechanical on purpose** — Greptile measured
  LLM severity judgment as "nearly random"; a failing test is an
  external oracle. Block on facts only; opinions (P2/P3, unproven,
  bogus, flaky, pre-existing) are advisory (`review/advisory.md`) and
  never block — the countermeasure to the 79%-nits failure.
- **The skip is a pre-flight, not a stage** — a declared chain cannot
  shed units mid-run (ADR 0014), so docs-only diffs are detected at
  the door, before anything is booked.
- **Verdict timing obeys the law** — only merge is cold. The lenses'
  check fires while each lens lives (red = one revise round); prove
  and divide are acts, never judges of a fixable workforce.

## As a PR hook (the universal wiring)

Every PR-generating stage gets the same tail:

1. the stage's unit(s) push the branch and open the PR, then write
   `pr-url` to their result;
2. the LEVY (not the worker — one wake per commission) runs
   `whl review <repo> --base <trunk> --head <branch> --trace-dir
   <the authoring job's dir> --from opencode:<sid>`;
3. the wake lands with the verdict. On accept, the PR is already
   merged (the merge gate did it). On reject, feed each
   `feedback/<name>.md` to that worker's NEXT brief — the refine
   round is the authoring program's, not the review's;
4. a worker may answer a finding only with code or a test; the repros
   under `test/review/` are the review's property and never edited by
   the author without the arbiter (the next review re-runs them).

## Knobs and limits (honest)

- **Economics are measured, not guessed**: ECONOMICS.md traces the
  rail's own 8-round recursion (tokens, duplicates, wall time) and
  lists the levers; `scripts/review-trace.mjs` re-traces any machine.
- **Gate cap 300s**: intake's dep install is budget-capped (150s per
  side, `npm ci --prefer-offline`); a repo that cannot fit degrades —
  repros needing node_modules classify bogus, never block wrong.
- **Prove cap 12**: at most 12 repros proven per review (each ≤3 runs
  ≤60s); the excess degrade to advisory with a receipt in verdict.json.
- **The loop is capped**: a branch spends at most `[stop] max_rounds`
  rejected rounds in a row (default 2, read from the BASE commit's
  `review-gate.toml`, like the band). The merge stage's reject banner
  announces the last allowed round; the next `whl review` levy is
  REFUSED with a receipt — round N of max, the last verdict and its
  feedback, and two exits: the overrule door at the last judged head
  (`whl ship <repo> --pr <n> --overrule <file.json>`, which merges
  exactly the bytes that verdict judged), or the owner. `--force` does
  not lift the cap; `--extra-round` is its own key — ONE more hunting
  round, on record, and only one: after that round rejects too, the door
  refuses again, and what remains is the overrule door or the owner
  raising `max_rounds` on the trunk (a visible, versioned change). The
  cap counts rounds, not merit: a sound third round is refused too, and
  a fix pushed after the cap cannot be re-reviewed yet.
- **Assert-vs-load heuristic**: a repro "fails on an assertion" iff it
  exits nonzero without a module/syntax error on stdout+stderr.
- **The divider IS mechanical now**: hooks/divide.sh broadcasts every
  blocked finding to every party and self-verifies (every id in every
  file, nothing invented, MAP carries the parties);
  the MAPPING's wisdom is the agent's, judged by you over time.
- **Metrics**: every finding lands in `review/ledger.jsonl` (lens,
  severity, outcome, head sha). Weekly: proof rate per lens (low =
  the lens guesses), resolution rate (proven findings fixed at
  merge), escape rate (each escape → a new INVARIANT), seeded recall
  (plant a known bug, count catches — the only honest recall measure
  when the same model family is on both sides).

## Test inheritance (adopt-on-fix, never write-at-review)

Reviewers NEVER write the repo under review — the HEAD checkout is
evidence, and repros are the review's property so an author cannot
"fix" a finding by rewriting its assertion (Greptile's measured
failure). But the tests lens' output is too valuable to throw away
(Meta ACH: 73% of generated tests were accepted by engineers), so the
handover is ADOPTION:

- `verdict.json adopt[]` lists every repro worth keeping:
  - `kind: "regression"` — PASSED on HEAD: guards correct behavior
    today, fails the day someone breaks it. Adopt immediately.
  - `kind: "repro"` — proved a blocking finding: adopt INTO the fix
    commit, assertion intact. A fix without its adopted test has not
    happened.
- The feedback files carry the adopt instruction per finding; the
  next review re-runs adopted tests as part of the repo's own suite
  (they live in the repo now, not under test/review/).
- This is also the INVARIANT compounding loop: every adopted test is a
  planted bug the next seeded drill must catch.

## Per-repo checklist

The repo under review owns its own "what right means":

- `INVARIANTS.md` at the repo root — the reviewer's checklist; every
  bug that escapes review adds an entry (the compounding trick).
- `QUESTIONS.md` at the repo root — the fixed questionnaire; keep it
  mechanical and evidence-shaped.

Without them the template's seeds are used (`INVARIANTS.template.md`,
`QUESTIONS.template.md` — copies land in the program folder as
INVARIANTS.md / QUESTIONS.md, so the briefs never dangle).
