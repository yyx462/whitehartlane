# Review agents — who converges, and what the rail should borrow

Survey for the review rail (`templates/pr-review/`). The question: which
simple, open-source LLM code-review agents converge fastest — fewest
review→fix rounds, a clear triage of findings, and a round that finishes
well inside 10 minutes? Five are compared and one is picked. Every source
is the project's own repository or document, read on 2026-12-10; the
Sources list pins the commit each link points at.

This builds on the first pass distilled in the header of
`templates/pr-review/README.md` (Anthropic /code-review, Cursor Bugbot,
OpenAI Codex, Greptile's address rate, obra's fresh-context reviewer, Meta
ACH, Simon Willison) and does not repeat it. New here: four agents that the
first pass did not open, obra's fix-loop files, and a newer Greptile
measurement.

Our starting numbers (measured by us on 112 rounds): mean round 30.2
minutes, 10 rounds under 10 minutes, stragglers of 45–98 minutes, 107
rejects and 5 accepts, one PR at 34 rounds, one planted bug with 8–9
"blocking" findings.

A label on every number:

- **[M]** measured by them — they ran it and published numbers.
- **[C]** claimed by them — docs or README, no numbers.
- **[I]** my inference — nobody measured it.

## The five, side by side

Stars are from the GitHub API on 2026-12-10. "No deadline found" means I
did not see one in the docs or the code I read, not that none exists. A
cell without a label is [C]: a fact from their docs.

| Agent | Shape | Round time | New bytes only in round 2 | Triage | Round limit | Per-project config |
|---|---|---|---|---|---|---|
| **Open Code Review** — `alibaba/open-code-review`, Go CLI, Apache-2.0, 59,126 stars | Filter files, bundle related files (max 10), one sub-agent per bundle, LLM fact-check, emit | Deadline 15 min per sub-agent × rounds; 300 s per model call [C]. Mean 66–478 s on benchmark v1, 268–2,029 s on v2.1 [M] | No fix loop. `--resume` reuses finished files; `session compare` sorts old findings | Severity and category badges; Fixed / Ignored marks | 1, 2 or 3 rounds by effort, default 2; stops early when a round adds nothing [C] | Four-layer rule chain; `--background-file` for requirements |
| **PR-Agent** — `The-PR-Agent/pr-agent`, bot and CLI, MIT, 16,985 stars | One model call per command, no tools | No deadline found; no time published | Yes: `/review -i` since 2023; finding state across runs on by default | `num_max_findings = 6`; chunk merge drops repeats | No fix loop; automatic retry stops after 3 failed attempts | `.pr_agent.toml` from the default branch; org settings repo; skills |
| **superpowers fix loop** — `obra/superpowers`, skill text, MIT, 335,648 stars | A controller agent runs review → fix → scoped re-review | No deadline for a reviewer | Yes: the re-review reads the fix diff only and verdicts each earlier finding | Minor findings never enter the loop; one fixer gets the whole list | 5 fix rounds per task; final review: one fix wave, no second | Plan file and ledger; no config file |
| **genai-code-review** — `cirolini/genai-code-review`, GitHub Action, MIT, 373 stars | Diff only; one call per chunk; JSON out | Mean 1.7–5.0 s on 21 small fixtures [M] | Yes, default on | Budget of 5; held-back findings listed; repeats dropped first | None; runs on every push | `.genai-review.yml` from the base branch |
| **claude-pr-review** — `danielparks/claude-pr-review`, GitHub Action, Apache-2.0, 0 stars, v2.1.0 (Nov 2026) | Wraps claude-code-action as a recurring PR reviewer | No deadline; posts what was queued when the turn ends | Yes: diff-of-diffs; identical pushes trigger nothing | None; the model decides | None | Prompt and allowed-tools inputs |

## What "fast" looks like in numbers

### Same model, two harnesses (Alibaba's benchmark)

AACR-Bench is 200 real pull requests from 50 open-source repositories, in
10 languages. Experts annotated the reference issues. An LLM judge scores a
comment as true or not. The harness allows 30 minutes per sample, plus 5
for Open Code Review or 1 for Claude Code and Codex. Caveats: Alibaba
measures its own tool, and the general-agent baseline is one configuration.

| Model | Harness | Precision | Recall | Mean time | Mean tokens | Comments per true issue |
|---|---|---|---|---|---|---|
| Claude-4.6-Opus | Claude Code v2.1.169 | 7.23% | 28.9% | 786 s (13.1 min) | 5.66M | 13.7 |
| Claude-4.6-Opus | Open Code Review v1.3.1 | 33.9% | 20.0% | 83 s (1.4 min) | 0.39M | 2.95 |
| Qwen3.7-Max | Claude Code v2.1.169 | 8.23% | 23.4% | 486 s (8.1 min) | 5.15M | 12.1 |
| Qwen3.7-Max | Open Code Review v1.3.1 | 25.2% | 18.3% | 281 s (4.7 min) | 0.62M | 4.0 |
| GLM-5.1 | Claude Code v2.1.169 | 8.37% | 20.8% | 850 s (14.2 min) | 4.04M | 12.0 |
| GLM-5.1 | Open Code Review v1.3.1 | 28.9% | 15.7% | 251 s (4.2 min) | 0.74M | 3.5 |

All [M], benchmark v1 (196 PRs, 1,506 reference comments). "Comments per
true issue" is my division of their two counts.

Read it this way [I]. The model did not change. The harness changed. Time
moved 1.7–9.5×, tokens 5–15×, precision 3–5×, and recall went down. This is
ADR 0011 ("eval the supervision, not the model") run by someone else, and
it is the main reason for the pick below.

### A second pass over the same bytes (same benchmark, v2.1)

Open Code Review v1.14.6 on 148 PRs. One review round against two rounds,
same model, same PRs.

| Model | Rounds | Precision | Recall | Mean time |
|---|---|---|---|---|
| Claude-5-Opus | 1 | 30.71% | 40.9% | 651 s |
| Claude-5-Opus | 2 | 24.98% | 44.84% | 1,027 s |
| Qwen3.8-Flash | 1 | 31.68% | 42.29% | 354 s |
| Qwen3.8-Flash | 2 | 24.59% | 54.11% | 717 s |
| Qwen4-Max | 1 | 34.89% | 32.33% | 268 s |
| Qwen4-Max | 2 | 28.57% | 34.3% | 463 s |

All 11 models that have both rows [M, plus my arithmetic]: the second
round costs 1.32–2.03× the time (mean 1.63), precision is lower in 11 of
11, recall is higher in 11 of 11, and F1 is lower in 7 of 11. Of all 22
rows, 4 average under 10 minutes.

### Rounds to merge on real PRs (Greptile, April 2026)

Greptile reviews PRs for 65,000 organizations. They count a cycle like
this: "A PR that opens, gets approved, and merges = 1 cycle. A PR that gets
fixes pushed and re-reviewed = 2." [M]

| PR size (lines) | under 10 | 10–49 | 50–199 | 200–499 | 500–999 | 1000+ |
|---|---|---|---|---|---|---|
| Mean cycles to merge | 1.27 | 1.51 | 1.91 | 2.38 | 2.81 | 3.54 |

By author: Claude 2.19 (156,219 PRs), human 2.21 (433,854), Codex 2.46
(20,455). Median 1, p90 4–5. Their caveats: an agent PR may have had an
in-agent review first, and "human" PRs may be AI-written too.

### One call against an iterated reviewer (CR-Bench, March 2026)

A single-shot reviewer (prompt "loosely based on" PR-Agent) against a
Reflexion reviewer told to hunt for missed bugs. GPT-5.2: usefulness falls
from 83.63% to 66.10%, signal-to-noise from 5.11 to 1.95. GPT-5-mini:
signal-to-noise falls from 2.89 to 0.91, which is more noise than signal.
[M] The authors call it a preliminary study.

### A third party counts the comments (c-CRAB, March 2026)

184 PRs, 67 repositories, 418 changed lines on average. Comments per PR:
PR-Agent 2.8, Codex 1.8, Claude Code 7.3, Devin 7.3; humans wrote 1.3. Two
annotators labelled comments on 6 PRs: useful were 17 of 18 for PR-Agent
and 31 of 40 for Claude Code. [M] Fewer comments were the more useful ones.

### Seconds, when the reviewer sees only the diff (genai-code-review, Sept 2026)

21 small fixtures: 15 with a seeded defect, 6 clean. gemini-3.8-flash: mean
5.0 s, precision 100%, silent on all 6 clean diffs. gpt-oss-120b: mean 1.7
s, precision 70%, and it commented on 5 of the 6 clean diffs. [M] The false
comments were, in the author's words, "confident claims about code the
model could not see" — constants defined outside the diff.

### What the numbers say together [I]

- Nobody publishes a measured count of review→fix rounds for their own
  agent. Round counts exist only as population data (Greptile) and as
  rounds inside one review (Alibaba).
- A tool-using reviewer that reads the repository takes minutes, not
  seconds. Only 4 of 22 rows average under 10 minutes. "Well inside 10
  minutes" is a cut, not a wait.
- A second pass adds findings and noise together. Our 8–9 "blocking"
  findings for one planted bug sit inside the general-agent column (6–14
  comments per true issue). The specialist column is about 3.
- On real PRs, rounds grow with PR size. Our round time does not follow
  diff size (correlation 0.1). So our time is overhead, and a deadline is
  what cuts overhead.

## Lever 1 — a time limit per reviewer

**Who: Open Code Review.** It is on by default. `--timeout <minutes>`
(default 15) is the "per-subtask budget, including LLM calls, tools, and
retry waits", multiplied by the number of rounds. Each model call has its
own 300-second timeout. The code wraps every sub-agent in
`context.WithTimeout` (`agent.go`). All [C] until a line says otherwise.

What happens at the cut, in their words:

- "In all cases collected `code_comment` calls become review comments"
  (architecture doc). The part that was delivered is used.
- A sub-agent that stopped early is judged file by file: "a file that
  already has comments lands in Completed instead of Failed" (`agent.go`).
- Files with nothing are marked failed and listed in
  `manifest.coverage.failed`. The CLI "emits available results before
  returning the error" and exits 1.
- With `--max-tokens-budget`, "a subtask already over budget gets one final
  round to submit findings". The prompt for that last round says: "The
  analysis budget is exhausted. This is the final round... Set
  declared_completion to partial if required analysis remains unresolved."
- `--resume <session-id>` later reviews only the files that did not finish.

**Others.** claude-pr-review posts whatever was queued when the reviewer's
turn ends, and turns a pending approval into a plain comment [C].
genai-code-review measured the opposite failure: a 2,048-token response cap
cut the JSON, and the review of a 15-file PR was lost (HTTP 400) [M].
PR-Agent and superpowers: no deadline for a reviewer found. (superpowers
tells the controller to wait in bounded 5–10 minute stretches, so "a stuck
or lost child is noticed within minutes" [C]. That is polling, not a cut.)

**How it squares with the two-round boundary [I].** A cap on rounds only
saves time if each round is bounded. Today our slowest lens sets the round.
Two conditions come straight from Open Code Review:

1. A cut must still produce a usable verdict with a coverage record. A
   round that ends with "no verdict" must not be able to reset the round
   counter.
2. A cut in round 1 leaves files unread. Round 2 reads only new bytes
   (lever 2). So round 2 must also take the unread leftovers, or a two-round
   PR can never reach an accept and always ends in the overrule door.

Do not copy their number. Their default is 15 minutes × 2 rounds = 30
minutes, which is our mean today (30.2). The mechanism is the borrow; the
value is ours to measure (open question 1).

## Lever 2 — only the new bytes in round 2 and later

**Who: all five, in some form.**

- **superpowers.** The re-review "is not a fresh review". It reads
  `FIX_BASE..HEAD`, where FIX_BASE is "the head the previous review saw".
  It verdicts every earlier finding ADDRESSED or NOT ADDRESSED ("'Attempted'
  is not addressed") and looks for new breakage "in the fix diff only". A
  finding on untouched code is out of scope: "it does not block this task
  and does not extend the loop." [C]
- **PR-Agent.** `/review -i` has reviewed "only the incremental changes,
  since the last review" since July 2023 (PR #94). Finding state across runs
  is on by default. Earlier findings go into the prompt with an 8,000-
  character budget, so the model "repeats a still-valid finding with its
  earlier wording instead of re-raising it reworded". A "Since the last
  review" section lists addressed, reappeared, still-open and new findings.
  [C] Qodo's hosted agent (closed source, same vendor) turns "fix loop
  optimization" on by default: from the second review it narrows to recent
  changes when you have resolved at least one of its findings and "your new
  commits contain fixes rather than new functionality". They warn it "may
  affect recall". [C]
- **genai-code-review.** `incremental: true`: "On a push, review only the
  new commits". A finding already raised is dropped before ranking. [C]
- **claude-pr-review.** A diff-of-diffs on each push; identical pushes
  trigger nothing. [C]
- **Open Code Review.** `ocr session compare` sorts the findings of an
  earlier run into New, Persisting, Resolved and Not reviewed. [C]

**Measured.** Nobody measured the saving. The other side is measured: a
second pass over the same bytes costs 1.32–2.03× the time and lowers
precision (Alibaba, above), and an iterated reviewer is less useful
(CR-Bench, above).

**The rule all five share: absence is not a fix.**

- PR-Agent: "Incremental and partial reviews do not resolve absent
  findings."
- Open Code Review, on the "Not reviewed" bucket: "Nobody re-checked it, so
  it is not resolved."
- claude-pr-review's prompt: an outdated comment "does not mean the issue
  was fixed".
- genai-code-review: the summary must say that an incremental run "only
  looked at recent commits".

And a clean verdict needs full coverage. PR-Agent approves a PR
automatically only when "the review covered the whole pull request: not an
incremental review". Open Code Review's resume reuses only the files that
the earlier run finished.

**How it squares with the two-round boundary [I].** It supports it. Round 2
is the last allowed round, so it must be cheap and it must be able to
accept. We are stronger than all five on re-verification: we re-run the
finding's repro test; they ask a model or trust a thread state. Copy their
coverage rule for the accept: an accept in round 2 = (earlier repros
re-run and passing) + (new bytes read) + (nothing left unread). A
delta-only round may reject. By itself it may not declare the PR clean.
One guard from Qodo: narrow only
when the new commits are fixes. New functionality in round 2 is a new seam
— park it (our ONE SEAM PER PR law).

## Lever 3 — merge duplicates into one ordered fix list

**Who.**

- **One identity per finding, with no line number.** Three projects use the
  same trick. genai-code-review: `file:category:normalised title`, because
  "a later push that adds an import at the top of a file shifts every line
  below it". PR-Agent: a hash over file, anchor line and normalised body,
  or over the suggested code (`inline_comment_dedup.py`, opt-in). Open Code
  Review: path, category and normalised snippet (`compare.go`). [C]
- **genai-code-review "panel mode".** Two models review the same diff.
  Findings are matched by file, category and normalised title. Both
  reported: confidence +15%. One reported: −30%. [C] The author adds:
  "There is no measurement yet showing the second opinion is worth what it
  costs."
- **PR-Agent.** `num_max_findings = 6`. A review split in chunks is merged
  by code: findings are "unioned in chunk order, dropping repeats", and a
  whole-PR judgment takes "the most conservative value any chunk reported".
  The merge verdict comes from deterministic checks, and "the model can
  only make the verdict more cautious". [C]
- **Open Code Review.** No duplicates between sub-agents by construction:
  each may comment only on its own files. A later round gets the findings
  "already confirmed by earlier rounds" in its prompt, and stops when it
  adds none. [C]
- **superpowers.** "Dispatch ONE fix subagent with the complete findings
  list — not one fixer per finding. Per-finding fixers each rebuild context
  and re-run suites; a real session's final-review fix wave cost more than
  all its tasks combined." Minor findings never enter the fix loop, and
  every round writes one ledger line: how many addressed, how many open. [C]

**Measured, against a plain cap [M, genai-code-review].** On a 15-file PR
with 10 seeded defects the model found all 10 and invented nothing. A
budget of 5 comments then cut five true findings. On a clean PR the model
invented two problems; the budget cut neither. Precision at the reviewer
fell from 83% to 71%, recall from 100% to 50%. The author's reading: "A cap
on volume does nothing about a review that is entirely noise." One run, two
cases — the author says so.

**How it squares with the two-round boundary [I].** It supports it, and it
helps twice. With 8–9 "blocking" items for one bug, the fixer answers one
thing nine times, and the prove gate runs nine repros. By the README's caps
(12 repros, 3 runs, 60 s each) the prove gate alone can take up to 36
minutes if repros run one after another — I did not read the gate code.
Merging before prove gives one repro and one fix item. So: merge and prove
first, cap by count last, and then list what was held back. Open Code
Review's own trick (one reviewer per file group) needs a file-partitioned
fan-out. Our lenses read the same files on purpose, so we need the merge.

## Lever 4 — a hard cap of two rounds

**Who.**

- **superpowers.** "A fix round is one fix dispatch plus one scoped
  re-review. Five rounds maximum per task." Rounds 1–3 resume the same
  implementer. Rounds 4–5 use "a fresh implementer on a more capable
  model". At the cap comes "the breaker": the controller rules on every
  open finding — park it with a ruling, or fix the load-bearing one.
  "Adjudicate only at the cap... Every adjudication is a ledger entry — a
  silent discard is forbidden." The final whole-branch review gets "exactly
  one scoped re-review of the fix wave... There is no second fix wave."
  And: "Past the cap, rounds don't converge — the failure is structural.
  Adjudicate and route." [C]
- **Open Code Review.** Inside one review the cap is 1, 2 or 3 rounds by
  effort, and the default is 2. Rounds stop early "when a round adds no new
  findings". If a later round fails, "keeping earlier findings". [C] The
  measurement above is the case for the default [M].
- **PR-Agent.** No fix loop. Per-commit reviews stop retrying "after 3
  failed attempts". The maintainer wrote in 2023 (old source): "We tried at
  the beginning to run PR-Agent `review` feature after every commit, and it
  was highly annoying. It fills your PR discussion page with endless
  reviews." Re-review on push is still off by default. [C]
- **Greptile [M].** Mean 2.21 cycles to merge, median 1, p90 4–5. Under 200
  lines the mean is below 2. From 200 lines up it is 2.4–3.5.

**How it squares with the two-round boundary [I].** The evidence backs a
cap, with three conditions.

1. **Round 2 must differ in kind from round 1.** New bytes only, and a fresh
   fixer. A second identical pass was measured to add noise, not signal.
2. **The cap needs a written breaker.** At two rejected rounds, every open
   blocked finding gets one recorded ruling: fixed, overruled with a reason,
   or parked to a ticket. This is superpowers' breaker. It matches our
   overrule door and the fixer's law "SIDE-NOTES ARE TRIAGED, NEVER
   DROPPED".
3. **Size caveat.** PRs of 200 lines or more need 2.4–3.5 cycles on average
   on real PRs. When the cap fires on a big PR, the structural answer is to
   split the PR, not to buy a third round.

No agent has measured two as the best number. Two is a ruling to test on
our own bench, not a found fact.

## Lever 5 — per-project review configuration

**Who.**

- **Open Code Review.** A four-layer chain; the first match wins: the
  `--rule` flag, then `<repo>/.opencodereview/rule.json` ("safe to commit"),
  then `~/.opencodereview/rule.json`, then built-in rules per language. The
  requirement goes in with `--background` or `--background-file`, and they
  call it "one of the highest-leverage flags for review quality". The file
  warns above 2,000 characters and is rejected above 8,000. [C]
- **PR-Agent.** `.pr_agent.toml` at the repository root, "read from the
  repo's default branch", with an organization-wide settings repository
  under it; `extra_instructions`; `SKILL.md` files inlined as text. The knobs
  of the loop are host-only: some are "Not settable from a per-directory
  `.pr_agent.toml`", and a repository file cannot turn on auto-approval. [C]
- **genai-code-review.** `.genai-review.yml` is "read from the pull request's
  base branch", because otherwise "whoever opens a pull request could set
  `ignore_paths: ["**"]` and review their own change out of existence". [C]
- **claude-pr-review and superpowers.** Prompt inputs; the plan file and the
  ledger. No config file.

**Measured.** Nothing measures a config file itself. The AACR-Bench paper
reports that "the granularity/level of context and the choice of retrieval
methods significantly impact" review performance [M].

**How it squares with the two-round boundary [I].** Keep two kinds of
setting apart. Per-project config holds what "right" means in this
repository: our INVARIANTS.md, QUESTIONS.md and the lens aspects. The
mechanics of the loop — the cap, the deadline, the prove caps — stay host
defaults: a repository may tighten them, and may loosen them only with a
ledger record. Read the config from the base commit, never from the PR
head. This is also the PRD's "a mind's pin = its nearest declaration".

## How the levers interlock

One record joins levers 1, 2 and 4 [I]: a per-file coverage ledger.

- Lever 1 writes to it. A cut lens leaves its unread files there, marked
  unread. Never marked clean.
- Lever 2 reads from it. Round 2 reads the new bytes plus the leftovers.
- Lever 4 closes on it. An accept is legal only when the ledger is empty and
  every earlier repro was re-run.

Without the ledger, a deadline and a delta-only round 2 combine into the
worst case: bytes that nobody read, in the last allowed round, scored as
"no findings".

## What this means for our own measurement

Alibaba's benchmark has the shape ADR 0011 asks for: one model, two
harnesses. Three rules to copy on the review bench (the frozen case pool of
PR #302):

1. Hold the model fixed. Change one lever per arm.
2. Report rounds, round time and precision together. Rounds alone reward
   silence: a reviewer that says nothing converges in one round.
3. Say who ran it, and with which judge. Alibaba's numbers are Alibaba's.

## Sources (all read 2026-12-10)

**Open Code Review**, commit `8b51667`, prefix
`https://github.com/alibaba/open-code-review/blob/8b516676af040fdea3727ffdc57d9e75eec1a046/`:
README.md; `pages/src/content/docs/en/architecture.md` (pipeline, rounds,
exit conditions); `pages/src/content/docs/en/cli-reference.md` (flags, exit
codes, resume); `pages/src/content/docs/en/configuration.md` (timeouts);
`internal/agent/agent.go` (deadline, per-file classification, early stop);
`internal/session/compare.go` (finding identity, four buckets);
`pages/src/content/docs/en/viewer.md`;
`pages/src/content/docs/en/review-rules.md`;
`pages/src/content/docs/en/reviewing-requirements.md`;
`internal/config/template/prompts/behavior_final_round.md` and
`internal/config/template/prompts/review_filter_task_system.md`;
`pages/src/content/benchmarks/v1.json` and `v2.1.json`. Benchmark harness
and paper: `https://github.com/alibaba/aacr-bench` (evaluation/README.md,
`--timeout-minutes` default 30) and arXiv:2601.19494 (January 2026).

**PR-Agent**, commit `c5af43a`, prefix
`https://github.com/The-PR-Agent/pr-agent/blob/c5af43a14fc9830574e37edce3b7a85a31d68555/`:
`docs/docs/commands/review.md`; `pr_agent/settings/configuration.toml`;
`docs/docs/usage-guide/configuration_options.md`;
`pr_agent/commands/pr_reviewer.py` (incremental review);
`pr_agent/algo/review_merge.py`; `pr_agent/algo/inline_comment_dedup.py`;
`pr_agent/algo/skills_loader.py` ("PR-Agent runs single-shot model calls
and has no tool-use loop"). Issue #328, maintainer comment of 2023-09-25:
`https://github.com/The-PR-Agent/pr-agent/issues/328#issuecomment-1733862875`.
PR #94 (incremental review, merged 2023-07-19). Hosted twin, closed
source: `https://docs.qodo.ai/code-review/optimize-review-focus-in-fix-loops`.

**superpowers**, commit `22f0b46`, prefix
`https://github.com/obra/superpowers/blob/22f0b463e7a5e579904dd6211a520321035526f7/skills/subagent-driven-development/`:
`references/fix-loop.md`; `re-review-prompt.md`;
`references/final-review.md`; `SKILL.md`.

**genai-code-review**, commit `0b32576` (v3.0.1), prefix
`https://github.com/cirolini/genai-code-review/blob/0b32576a38eca3a0dde5655830fb6307efaa85c5/`:
`README.md`; `docs/results/README.md`; `docs/case-study.md`.

**claude-pr-review**, commit `5fa85d7` (v2.1.0), prefix
`https://github.com/danielparks/claude-pr-review/blob/5fa85d78c53d0edca358613766290cee89930a6d/`:
`README.md`; `action.yaml`.

**Papers and posts.** Greptile, "Rise of the Overnight Agents" (Daksh
Gupta, 2026-05-05):
`https://www.greptile.com/blog/rise-of-the-overnight-agents`. CR-Bench:
arXiv:2603.11078. c-CRAB, "Code Review Agent Benchmark": arXiv:2603.23448.

## Verified-failure list (so nobody re-chases them)

- `coderabbitai/ai-review-gate` — Not Found on 2026-12-10. CodeRabbit's
  reviewer is closed source; only `coderabbitai/skills` is open (MIT). Not
  compared.
- `maxnowack/anthropic-code-review` — Not Found on 2026-12-10.
- `qodo-ai/pr-agent` moved to `The-PR-Agent/pr-agent` (MIT in 2026).
- No candidate publishes a measured review→fix round count, and none
  publishes a p50 or p90 round time. genai-code-review gives one mean on 21
  small fixtures; Open Code Review gives means only.
- Not reached: PR-Agent's `pr_reviewer.py` is 150 KB and I read its docs
  and docstrings, not all of it. I did not read our prove-gate code, so the
  "36 minutes" is arithmetic on the README's caps.

## Keeping this file honest

1. Every link was read on 2026-12-10 at the pinned commit. Re-verify before
   extending.
2. Alibaba's benchmark is vendor-run and LLM-judged. Use its direction, not
   its absolutes.
3. "No deadline found" means not seen in what I read.
4. Old sources are marked: PR-Agent's incremental review (2023) and the
   maintainer comment (2023).

## The pick — Open Code Review (`alibaba/open-code-review`)

1. It is the only candidate with a same-model, two-harness measurement.
   Time, tokens and precision moved when only the supervision changed. That
   is our law, already run by someone else.
2. It is the only one with a wall-clock deadline per reviewer on by default,
   and with the parts that make a cut honest: partial findings are kept,
   each file is marked, unread files are named, the exit code says so, and
   `--resume` finishes the rest.
3. It stops on a signal, not on patience: two rounds by default, an early
   stop when a round adds nothing new, and earlier findings carried forward
   so a later round does not repeat them.

Honest limits. It is not small code (about 1,400 files); its loop is simple
and its repository is not. It has no fix loop at all — the fix side is
borrowed from superpowers and PR-Agent below. Its benchmark is vendor-run.

Why not the others, in one line each:

- **PR-Agent**: simplest, and the best documented on levers 2 and 5. But no
  deadline, no published time, and one call cannot read the repository.
- **superpowers**: the best fix loop; most of the fix-loop rules below are
  its. But no reviewer deadline, no mechanical proof (its re-reviewer is
  told not to re-run the suite), and no numbers.
- **genai-code-review**: fastest by far, and the only one that published a
  measurement against its own design. But diff-only, and its own author
  shows why diff-only is risky.
- **claude-pr-review**: two good ideas, in a new repository with no users
  yet.

## Borrow

1. **A deadline with a last-call turn** (Open Code Review). Each lens gets a
   wall-clock budget, and each model call a timeout. Before the cut, one
   submit-only turn: stop reading, file what you have. A cut lens must
   declare itself PARTIAL.
2. **A coverage ledger** (Open Code Review `manifest.coverage.failed`;
   genai-code-review "Not reviewed"; PR-Agent's coverage footer). Every
   verdict lists what was not read. Accept needs the list empty. Silence
   means "did not look", never "found nothing".
3. **Finding identity without line numbers** (genai-code-review, PR-Agent,
   Open Code Review). Merge duplicates across lenses before prove: file,
   category, normalised title or snippet. Keep the witnesses. [I] Our repro
   gives a second, mechanical key: same file, same failing assertion.
4. **One ordered list, one fixer** (superpowers). Advisories never enter the
   fix loop. Each round writes one ledger line: how many addressed, how many
   open.
5. **A scoped round 2** (superpowers, PR-Agent). The lenses read
   `FIX_BASE..HEAD` only and give each earlier blocked finding a verdict; in
   our rail the repro re-run gives that verdict. A finding on untouched code
   becomes an advisory and cannot extend the loop.
6. **Stop on "no new findings"; adjudicate at the cap** (Open Code Review,
   superpowers). At two rejected rounds every open finding gets one recorded
   ruling: fixed, overruled with a reason, or parked to a ticket. No silent
   drop.
7. **Round 2 is a different kind of round** (superpowers). A fresh fixer,
   not the author's transcript. A cheaper model may run the scoped
   re-review: "Scoped re-reviews of small fix diffs take a cheap-to-mid
   tier."
8. **Config from the trunk, mechanics host-only** (PR-Agent, genai-code-
   review, Open Code Review).

## Do not borrow

1. **An LLM fact-checker as the truth gate** (Open Code Review
   `REVIEW_FILTER_TASK`). Its rule is good — "remove only the comments that
   this diff **proves** to be factually wrong" — but precision after the
   filter is still 25–35% [M]. Our repro test is the stronger oracle. Keep
   it the only blocker.
2. **Extra recall rounds over the same bytes** (Open Code Review, effort
   medium and high). Measured: 1.32–2.03× the time and lower precision in 11
   of 11 models [M]. We need fewer findings, not more.
3. **A count cap as triage** (genai-code-review `max_comments: 5`, PR-Agent
   `num_max_findings = 6`). Measured once: it cut true findings and kept the
   false ones [M]. If a cap stays, list what it held back.
4. **Diff-only reviews for speed** (genai-code-review; PR-Agent's single
   call). Seconds, yes. But a context-blind model "will invent problems
   about the parts it cannot see" [M: noise 83% for one model]. Our lenses
   read the repository on purpose.
5. **A reviewer that reads the PR conversation** (claude-pr-review gives it
   every comment and thread). That is the contamination our fresh-context
   rule exists to stop.
6. **A verdict taken from the fixer's report** (the superpowers re-reviewer
   is told "Do not re-run the suite" and checks the fixer's test output
   against the diff). We run the test.
7. **Review on every push by default** (PR-Agent's maintainer: "highly
   annoying"; genai-code-review runs on `synchronize`). Our law is one wake
   per commission.
8. **Unmeasured arithmetic** (genai-code-review panel: +15% and −30%
   confidence; Qodo: narrowing converges faster). Both say they are
   unmeasured. Treat them as hypotheses for our bench.

## Open questions

1. What deadline fits a lens? Open Code Review's rows say a repository-
   reading reviewer averages 4.5–34 minutes on real PRs. We need our own
   curve: what share of true findings lands after minute 5, 8 and 12? Does
   the ledger hold a timestamp per finding?
2. Does a cut lose real P0s? Run the seeded drill at each deadline and
   compare recall with the uncapped rail.
3. How many of our 8–9 findings merge into one under the identity key, and
   under the repro key? Does merging before prove leave the 12-repro cap
   unused?
4. Can round 2 accept after a cut round 1, and who reads the leftovers and
   within what budget?
5. Is the prove gate itself a straggler? Up to 36 minutes by the README's
   caps, if repros run one after another.
6. Where does the cap fire? Greptile's data predicts PRs of 200 lines or
   more. Do those exits become splits, overrules, or `--force`?
7. Does a scoped re-review on a cheaper model give the same verdict on real
   fix diffs?
8. Does Qodo's narrowing hold for us? One bench arm: full re-read against
   new-bytes-only, same cases, same model.
