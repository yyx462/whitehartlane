---
name: delete-comment
description: >-
  Run the comment diet on one section of this repo: list every comment,
  sort each one (a tautology or a stale line is deleted, an excuse is
  deleted and filed as an issue, a decision record moves into an ADR),
  prove that only comments changed, then cap the section with a
  comment-budget.json and estimate what a full diet would shed.
  Triggers: "diet the comments in X", "delete the comments", "which of
  these comments can go", "comment budget", "how many lines would we shed".
---

# delete-comment — diet one section's comments

One job: take a named **section** — a list of files or globs — and leave
behind only the comments a reader would be misled without. Everything
outside the scope stays byte-identical. The section ends with no prose in
its code, one ADR holding its decision records, one issue per excuse, a
budget that keeps the count from creeping back, and an estimate.

A diet changes comments and nothing else. The **fence** is the proof: the
same green before and after, and code that minifies identically. Keep the
baseline, the inventory and the drafts in `TASK.md` at the worktree root
(gitignored).

## 1. Baseline — before touching a byte

```bash
node test/review-bench/bench.mjs cases | tail -1     # the pool hash
npm run test:one -- <the section's test file>         # the lane (rules: AGENTS.md)
node skills/delete-comment/count-comments.mjs --lines <globs>
```

**Done when** the pool hash, the lane's tail and the counter's `TOTAL`
line are written down.

## 2. Inventory

One table row per comment *unit* — a contiguous block, or one trailing
comment: file:lines, a gist, a category, an action. Sort each unit by
asking, in order, and stop at the first yes:

1. **Stale** — follow every reference into the code. Has the named file,
   function or hook moved, or stopped doing what the comment says?
2. **Excuse** — is it explaining why a hack is acceptable?
3. **Decision record** — would a competent reader change this code, or be
   misled by it, without the comment?
4. Otherwise **tautology** — the code, a test name, a usage string or a
   README already says it.

**Done when** every line of the counter's list sits in exactly one row and
the rows' line counts add up to the `TOTAL`.

## 3. Act

- Tautology and stale: delete the comment. A stale one that carried a real
  decision gets its corrected fact written into the ADR.
- Excuse: delete the comment and file an issue —
  `gh issue create --repo yyx462/whitehartlane`, title `comment-diet: …`,
  body in four parts: the comment, its file:line at the base commit, the
  hack it excused, the fix. If `gh` is unusable, write the drafts into
  `TASK.md` and say so in the report. An excuse without an issue is a
  dropped finding.
- A **pin** is different: a test that holds a known hole in the thing under
  test, not in the scoped code. Keep the test, keep ONE line naming the
  pin, move the explanation into the ADR.
- Decision record: move it into ONE ADR for the section,
  `docs/adr/<next free number>-<section>.md`, with Context, Decision and
  Consequences. In the code leave at most a one-line pointer (`ADR 00NN`)
  where a reader would otherwise be misled.

Then stand the fence up again:

```bash
npm run test:one -- <the section's test file>         # the tail of step 1
node test/review-bench/bench.mjs cases | tail -1      # the hash of step 1
BASE=HEAD node --input-type=module -e '
import { execFileSync } from "node:child_process"; import { readFileSync } from "node:fs"; import { transformSync } from "esbuild"
const min = (s) => transformSync(s, { minify: true, loader: "ts" }).code
for (const f of process.argv.slice(1)) console.log(min(execFileSync("git", ["show", `${process.env.BASE}:${f}`], { encoding: "utf8" })) === min(readFileSync(f, "utf8")) ? "same" : "DIFF", f)' -- <the js/ts files>
```

`same` on every line means the diet changed comments and nothing else; it
runs against the working tree, so it is run before the commit. A `DIFF` is
code you broke: find it before going on. For a language esbuild cannot
read, the proof is the lane plus a diff that removes comment lines only.

**Done when** the lane is exactly as green as before, the hash is the same
and every file reads `same`.

## 4. Ratchet

Write `<the section's directory>/comment-budget.json`:

```json
{ "scope": ["<glob>", "<glob>"], "maxCommentLines": <N> }
```

N is the count AFTER the diet. `test/comment-budget.test.ts` finds every
`comment-budget.json` under the repo and fails the lane when a scope
carries more comment lines than its N, printing the count, the budget and
how to lower it. A scope entry that matches no file fails too, so a
renamed file cannot empty a budget silently. The budget only goes down: to
admit a new comment, delete an old one.

**Done when** `npm run test:one -- test/comment-budget.test.ts` is green,
and N set one lower turns it red with the count in the message.

## 5. Estimate

```bash
for d in src bin templates test skills scripts plugin web global; do printf '%-10s ' "$d"; node skills/delete-comment/count-comments.mjs --exclude 'test/review-bench/cases/**' "$d" | tail -1; done
```

Report the table per directory, the total, and the section's own count
before and after. The counter reads js/ts, shell, python, toml, css and
html; it lists what it skipped, and it counts a heredoc body as data.

**Done when** the table's total is the sum of its rows.

## 6. Report and commit

Commit locally; the owner lands the PR. The report carries units and lines
per category before → after, the pool hash before and after, the lane
tails, the ADR path, the budget path and its N, issue URLs, the estimate
table, the commit sha, and what was parked. Draft the PR body in
`TASK.md`: it opens with a `**BEFORE** — …` line and an `**AFTER** — …`
line, then a `| dimension | BEFORE | AFTER |` table — gwt refuses a push
without them.

## Hard rules

- **`test/review-bench/cases/` is frozen.** Any byte there changes the
  pool hash and invalidates every comparison, whatever the scope says.
- A path outside the scope stays byte-identical, READMEs included.
- Each comment leaves through one of three doors — gone, an ADR, an issue —
  and the report names which, per category.
- Verify a stale verdict against the code before deleting: a reference
  that still holds is a decision record.
- Single-file lanes go through `npm run test:one --`; the identity and the
  push rules are AGENTS.md's.

## Stop

Committed and reported → STOP.
