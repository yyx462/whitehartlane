# INVARIANTS.md — what "right" means in this repo

The reviewer's checklist (read by `whl review` and by humans): walk
this list and try to violate each with the change under review. Every
bug that escapes review adds an entry — that is the compounding trick
(the Bugbot-rules / Codex-guidelines pattern).

- **INV-1 No retire while any worker is working.** Every stop, drain,
  and retire path waits on OBSERVED not-working state for every pane;
  a fixed sleep is never the wait. Areas: the engines' stop/drain
  paths. Test: fake port with a pane stuck "working"; assert the
  retire waits (the run #17 escape — coworker stop settled on a 5s
  mail-quiet beat while the interviewer pane was still writing).
- **INV-2 Every validated field reaches an engine.** If the parser
  accepts a manifest field, some engine reads it — refuse, never
  vanish. Areas: `src/teams.ts` and `src/spur.ts` parsers ↔ the
  engines that load those fields. Test: set the field; assert
  observable behavior changes.
- **INV-3 One function per decision.** A decision ("is this unit
  done", "which model now") lives in exactly one place; a second site
  making the same decision is itself a finding even when the two
  currently agree. Test: grep synonyms (sleep, settle, drain, idle,
  done, wait); every hit must route through the one owner.
- **INV-4 Verdicts are honest.** check judges, run acts, grade binds,
  signal/end observe; an infra failure is never reported as an answer.
  Test: break the hook; assert the failure lands as fault, not verdict.
- **INV-5 Agent state comes from API fields.** OpenCode
  `error.type`/`finish`, herdr `agent_status` — never pane screen
  text. Test: grep control flow for screen/log-text scraping of panes.
- **INV-6 One wake per commission.** Retire/abort/orphan wake the levy
  exactly once; pause never does.
- **INV-7 Ordering lives in the chain, never in brief text.** A brief
  that says "do this after that" is a finding; the [[stage]] order is
  the only ordering.
- **INV-8 A blocking review finding is a fact.** `pr_review`
  (`src/review.ts`) blocks a merge ONLY on a `P0`/`P1` finding whose
  `repro_cmd` fails on HEAD twice; everything else is advisory.
  Unproven, passing, flaky, and `P2`/`P3` findings never block. A
  review that blocks on opinion fights Greptile's 79%-nits failure.
- **INV-9 A timeout fires on silence, never on work.** An ACP prompt
  watchdog cuts a worker only after a full silence budget with no agent
  update (the budget re-arms on every update) or at the named hard cap
  (4x the budget); a fixed wall-clock timer that cancels a streaming
  worker is a finding. Areas: `src/runtime.ts` prompt watchdog ↔ the
  `deadline_s` budgets in `review.ts`/`spur.ts` and the task default in
  `dispatcher.ts`. Test: a fake agent streaming past the deadline
  finishes, a silent one is cut, one that never falls silent stops at
  the cap, and two parallel streaming lenses do not fail their stage
  (the r-40cb1d3b escape — a 360 s timer cancelled both lenses
  mid-stream on `merge-pre-suffix` and the review was lost. Working
  agents also sit silent for a 62 s tool call (r-43c6de74) or a 120 s
  provider stall that opencode retries (r-49b5c835), so the silence
  budget stays in whole hundreds of seconds — never a tighter knob).
- **INV-10 A model is chosen by one file, never by a caller.** No door
  accepts a model id — `--model`, `model =`, and `fallback_models` are
  refused at every depth (`refuseDirectModels`). A run names a level
  (`thinking | simple`), `ladderWorker` walks that level's ordered
  ladder from `~/.config/whl/models.toml`, a rung that fails to start
  or whose prompt dies is skipped for the next, and a run stops only
  when the ladder is empty — naming every rung it tried. The model is
  set for real: an id the agent rejects fails its rung, and an agent
  that cannot set a model starts nothing. Areas: the
  one owner `src/models.ts` ↔ its callers `spur.ts`, `review.ts`,
  `dispatcher.ts`, `teams.ts`, `mcp.ts`, `bin/whl.ts`, and the model
  call in `runtime.ts`. Test: a model id
  at any depth throws; a start failure and a dead prompt each move to
  the next rung; `modelsUsed` and the `model` events name what ran
  (the 2026-12-18 escape — a spur migrated to v2 pinned
  `model = "zhipuai-coding-plan/glm-5.3"` in four `spur.toml` files;
  across the Blackboard's first 41 runs 0 carried a model id, the
  start-only ladder fired 0 times, and opencode's ACP had answered
  "Method not found" to the only model call the runtime made —
  swallowed — so no asked-for model was ever set; 27 of 32 failed runs
  timed out mid-prompt).
- **INV-11 Only a finished turn is an answer.** A prompt whose turn
  ended on anything but `end_turn` (`cancelled`, `max_tokens`,
  `refusal`) fails the unit; its text is never read as a result. The
  one owner is `acpRuntime.prompt()` in `src/runtime.ts`; every
  caller — `spur.ts`, `dispatcher.ts`, `consult.ts` — inherits it, and
  the ladder treats it like any dead prompt (next rung, `INV-10`).
  Test: a lens answering `cancelled` after streaming text rejects the
  prompt, and a review whose two lenses are stopped mid-turn says
  `error` and records no verdict (the r-c0f1b622 escape — two lenses
  stopped at 76 s and 136 s, opencode answered `cancelled` with no
  text, and the review recorded `accept` with 0 findings and published
  a knowledge note).
- **INV-12 A lens is briefed to finish.** The review preamble carries
  one TIME BUDGET — read the diff once, at most 2 repros each run once
  on HEAD, note a finding the moment its repro fails, then answer and
  STOP — and `src/review.ts` is its one seat. A preamble that asks for
  repro proofs without a budget, or that carries two budgets, is a
  finding. Test: a recording runtime shows the budget in every lens
  brief (the 2026-12-18 escape — v1 measured this line at 23 → 7 min
  with every planted key found (#321); the v2 rewrite kept the
  deadline and dropped the sentence, and 0 of 26 reviews completed.
  On one 167-line diff, one run each, the budgetless brief took
  1023 s and the budgeted one 514 s).
- **INV-13 A knowledge note carries lineage or says it is unlinked.**
  `store.publishKnowledge` (`src/store.ts`) is the one owner: a note
  whose `job_id` resolves neither from the caller nor from the ambient
  `WHL_JOB_ID` is refused unless the caller passes `unlinked: true` —
  a deliberate job-less note. Every door inherits it: MCP
  `knowledge_publish` (a coordinator has no `WHL_*` env, so it passes
  `job_id` or `unlinked`), CLI `whl knowledge add` (`--job` /
  `--unlinked`), and the internal writers (`review.ts`, `spur.ts`,
  `consult.ts`) always stamp. Test: a coordinator publish with neither
  is `isError` naming both exits and writes nothing; `unlinked: true`
  writes a note with no `job_id`; a `pr_review` verdict note carries
  the review's `job_id`/`run_id` (the 2026-12-28 escape — all 7 notes
  on the Blackboard had `job_id = NULL`, every coordinator and
  `pr_review` publish was born unlinked and the Board filed them as
  `legacy`; the `hud-logging` briefing was never read by its 6
  workers).
