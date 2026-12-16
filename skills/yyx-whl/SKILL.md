---
name: yyx-whl
description: >-
  Use when a task fits multiple agents and the caller wants to walk
  away: independent units (fan-out) or role-playing members with their
  own briefs, models, and isolated contexts (coworker), run on the
  WhiteHartLane rail — pre-defined workflow kinds, customizable hooks and
  members, one report and one wake at the end. Triggers: "spawn a
  workflow/spur", "run this as a coworker job", "let agents do it while
  we continue", whl / WhiteHartLane / levy / spur, or status on a running
  spur (jobs / abort / continue).
---

# yyx-whl — levy a spur, never babysit it

> Source of truth for the yyx-whl skill. The yyxSkills library carries
> only a trigger stub pointing here, so this contract changes atomically
> with the door it documents — never in a second repo, a second PR.

One job: turn a bounded task into a spur — scaffold, levy with `whl run
--from`, hand back immediately. You are the **levy**: you commissioned
it, you do not coach it. Refuses: babysitting (`yyx-notify` is the
doorbell, not you), session copying, and doing the work yourself that a
spur should do.

## Commands (the door: `whl` = WhiteHartLane)

```
whl spawn --agent <kind> --task <prompt|@file> [--cwd <dir>] [--model <p/m>] [--root <dir>...] [--show <mode>] (--from <tool>:<sid> | --wait)
                                              # single-worker bounded task on any supported agent
                                              # (opencode, pi, claude, codex, gemini, agy, cursor, grok, mock)
whl run <folder> (--from <tool>:<sid> | --wait)
                                              # levy a multi-unit/staged program; prints job:, log:, trace:
                                              # (every levy requires --from, --wait, or explicit --unattended)
whl jobs                                       # every Job on the OS disk, one line each
whl events [sid]                               # the trace, oldest first
whl audit                                      # live panes on the node, through the driver
whl pause <jid> [--wait 2m]                    # graceful park (drains to a boundary)
whl abort <jid>                                # kill now; driver confirms each pane gone; pointers survive
whl continue <jid>                             # rebirth a parked run from its sessions
whl fork <jid>                                 # deliver a booked wake into a reborn levy pane
```

The window (UI): `http://127.0.0.1:8787` — Spurs / Spur Status / Spur
Runs; the events trace pane shows every booked fact.

## Gates (ordered — a gate can end the run)

1. **Is it spur work?** Bounded task, definable done, where the caller
   walks away. One delegated worker pane → `whl spawn` (no `workflow.toml`
   needed; materializes under `<os-home>/spawns/`). Multiple panes
   (fan-out: independent units; coworker: members that depend on each
   other) → `whl run <folder>`. Interactive or one-answer work → do it
   yourself, STOP.
2. **Write the brief (and scaffold `workflow.toml` for multi-unit spurs).**
   - **Skills in spawned briefs:** If the task needs domain, craft, or
     report skills, open the brief with the **concrete, model-invocable
     leaf skills** (e.g. `@emil-design-eng @show-me`), verified against
     what the target agent harness can load. Router skills marked
     `disable-model-invocation: true` (e.g. `@ask-emil`) cannot be called
     by a worker — resolve to the leaf skill before spawning.
   - **External roots (`--root`):** Pass repeatable `--root <dir>` on
     `whl spawn` (or list in `roots.txt` for `whl run`) for every
     directory outside `--cwd` that the brief asks the worker to read or
     write (least privilege). Unexpected asks outside declared roots are
     judged on the rail by JEV (`permission-needed`), never left for a
     human click.
   - **Multi-unit `workflow.toml`** (in the project, committed), minimal
     template:

   ```toml
   [workflow]
   name = "my-spur"
   spur_id = "my-spur"   # set it explicitly, or it is derived with a
                         # loud warning (spur_id after ADR 0009)
   kind = "fan-out"      # or "coworker"
   slots = 2
   worker_kind = "opencode"

   [[stage]]
   id = "shards"
   topology = "fan-out"              # or solo (one briefed worker)
   preamble = "SHARED: one JSON row per file."
   units = [
     { id = "csv", brief = "Parse ONLY *.csv in data/." },
     { id = "parquet", brief = "Parse ONLY *.parquet in data/." },
   ]
   check = "bash hooks/shards-check.sh"  # optional: judges THIS stage

   [[stage]]
   id = "review"                     # roles that TALK
   topology = "coworker"
   check = "bash hooks/review-check.sh"  # the STOP CEREMONY (below)
   members = [
     { name = "qa", brief = "…", initiates = true },
     { name = "author", brief = "…" },
   ]

   [[stage]]
   id = "grade"
   topology = "gate"                 # the rail ACTS — no workforce
   run = "bash hooks/verify.sh"     # the final, deliberately cold verdict
   ```

   Author's tie-breaker (ADR 0014 — ONE authoring story, [[stage]];
   the door REFUSES `[[step]]` tables and `hooks.units`): judge a
   stage's own workforce → `check` on that stage; the rail must ACT
   (install, promote, final verify) → a `gate` stage's `run`; minds
   that must talk → coworker `members`; one mind composing probes →
   lab. NO `dag.mjs`/`spur.mjs` in a fan-out/coworker spur folder —
   the door refuses the step file (ADR 0014). Waves come free: a stage
   opens when every earlier stage settled, and fan-out units run
   parallel under `slots`.

   VERDICT TIMING (the law): **a judge that can reach its author
   MUST.** A stage `check` fires while the workforce still lives —
   solo/fan-out at each worker's finish; coworker at the exchange's
   STOP: red hands the check's stderr VERBATIM to the stop's author
   for ONE revise round, panes still up; a second red fails honestly.
   A hosted station's stop verdict is its stage check ONLY (a parent
   `[hooks]` verdict never judges a station). A gate's `run` is the
   one deliberately COLD verdict — after the chain settles; use it to
   act or for the final word, NEVER to judge a workforce you wanted
   fixable. If you are about to add a gate whose job is "check what
   the exchange produced", stop: that check belongs on the stage.
   Coworker needs `members/*.md` (or stage `members`), one brief per
   member — a brief is a prompt, write it like one. HOOKS ARE
   KIND-SCOPED: a standalone coworker runs `counts` and `verdict`
   (both real commands — `counts = "true"` once killed a run at
   report time, j-64e035); in a chain, the coworker STAGE's `check` is
   the verdict — never scaffold `units`/`grade` into a coworker toml
   and never expect a parent `[hooks]` verdict to judge a station.
   Copy a shape from this checkout:
   `examples/fan-out-spurs/staged-waves` (solo → gate → fan-out),
   `examples/chain-spurs/hand-off` (a coworker stage in a chain),
   `examples/lab-spurs/git-wave` (the lab rail). Read docs/STAGES.md
   and ADR 0014 (one authoring story) before inventing a shape.
   Every brief names its deliverable — the artifact that station
   hands back for the human to read (see Deliverables). A commission
   that never said what to read at the end still gets one: the
   guarantee is the levy's to enforce, not the commissioner's to
   remember (receipt: the whl-interview session behind
   `docs/zen/2026-10-25-zen-7.md` — four healthy levies, two full
   interviews, not one artifact the commissioner could read).
3. **Levy** — pick ONE explicit wake consumer (the door refuses without
   one):
   - `--from <tool>:<your session id>` — async levy wake back to your
     session (`whl spawn ... --from opencode:<sid>` or `whl run <folder>
     --from opencode:<sid>`). Prints `job:`/`log:`/`trace:` and returns
     immediately → STOP.
   - `--wait` — foreground wait on the durable `wake.json` receipt. Run
     inside your harness's tracked background shell so its exit wakes
     you; works from any harness even when you have no session id.
   - `--unattended` — explicit fire-and-forget opt-in (nobody gets a
     wake). Only when chosen; say so to the user.
   Note on models: `whl spawn` defaults `opencode`/`pi` to
   `zhipuai-coding-plan/glm-5.3-flash` and leaves `claude`/`codex`/`agy`/
   `grok` on their native defaults. Verify a requested `--model` against
   the target harness catalog before spawning (never silently swap).
4. **Hand back**: report `job:` / `trace:` lines and ONE sentence —
   "levied, I'll be woken when it ends; check the window meanwhile."
   STOP. Do not poll `whl jobs` in a loop, do not sleep-and-check, do
   not watch the log.

## Hard rules (each one fails review)

- **Never drive whl untracked.** When YOU must wait on a whl run (the
  e2e battery, the pr-review drill, any scripted levy-then-wait), run
  it in your harness's tracked background shell so its finish wakes
  you — never nohup/`&` detached. A whl-driving command you cannot
  hear finishing is an information gap you made; the operator-side
  twin of the `--from` law (receipt: pr-drill round 3, 2026-10-26 — a
  detached run finished failing and the driving session sat idle).
- **Never babysit.** No polling loops, no waiting on the orchestrator —
  the wake is the ONLY delivery. If you are a pane (a worker of another
  spur), the wake lands as a prompt in your own conversation, and your
  rail holds you in a booked wait meanwhile; if you are a chat, the
  doorbell rings; if you are gone, `whl fork <jid>` rebirths you.
  Babysitting is the exact failure mode this exists to kill.
- **Never copy a session.** `--from` books a pointer
  `{tool, session_id, since}` — the checkpoint. No snapshots, ever.
- **One wake, at the end.** Retire/abort/orphan wake you once; pause
  never does (you asked for it). Do not promise progress updates.
- **A worker is not you.** If the spur's work needs YOUR judgment
  mid-flight, the scaffold is wrong — fix the briefs, not your watch.
- **Parked ≠ broken.** paused/aborted/orphaned are parks; the human
  (or you, when asked) types `whl continue` — nothing auto-continues.
- **A stall is a claim about messaging, not work.** A stalled/failed
  row means the pane stopped talking — the work may have finished and
  pushed before the stall killed the report (2026-10-27 j-dea2bd
  salvage). Before mourning or re-levying, check the panes' actual
  artifacts: `whl audit` for the fleet (the node's own list, through
  the driver), the booked worktree's
  branch and churn, the captures dir. Never re-do work a worktree can
  prove done.
- **No deliverable, no done.** Every commission ends with ONE
  readable artifact for the human (Deliverables below) — a report of
  pointers is a failed report, whatever the brief said or forgot.

## Deliverables (every commission ends with something to read)

Whatever the task, the human ends holding one readable artifact — a
diagram, an HTML page, a PNG — never a bare pointer. The taste is
FIXED (stated reading preference; the worker re-derives nothing):

| tier      | shape | when |
| --------- | ----- | ---- |
| default   | Mermaid `flowchart` (structure, topology) and/or `sequenceDiagram` (ordering, interaction) in the report itself | every report — real names, real numbers, one diagram answers one question |
| html      | one focused HTML artifact, product-matching type and spacing, opened with `open` | the point needs density or interaction a diagram cannot carry |
| showcase  | one yyx-terminal-diagrams PNG (2x, filed under `~/Pictures/term-diagrams/`) | the artifact IS the product — a walkthrough to forward, a team-facing explainer. Costly: one per commission, earned by the ask, never the default |
| plain     | pseudocode / diff / table | the point is logic or a change, not a shape |

Failed deliverables: unstyled HTML the user must tune, prose walls,
pointer-only reports. Deeper reading preferences: `~/wiki/language/`
(read the index first).

## Output contract

The hand-back is exactly: the door's `job:`/`log:`/`trace:` lines, the
spur id (`project/spur_id`), and the one-sentence hand-off. Later, when
the wake arrives, relay `wake.json`'s message + report path verbatim,
then name the deliverable: what to open, one line on what it shows. If
the report carries no artifact, render the deliverable yourself from
the report before handing over — a gap you forward is a gap you made;
the missing requirement goes into the next spawn's briefs.
If the wake (message or report) surfaces a defect in whl/WhiteHartLane
itself — a contract programs keep re-tripping (heartbeat path ambiguity,
hook stdout purity, run-dir vs source-dir) — file one issue per defect
on yyx462/whitehartlane (symptom / root cause / job id / run-dir pointer)
and say so. Run-scoped workarounds (program-folder briefs, hooks) are
the spur's to make; an OS fix is a ticket, never a mid-run edit of
WhiteHartLane or this skill.

## The PR review hook (every PR-generating stage's tail)

`whl review` — the adversarial pre-merge rail. The ship gate's trigger
surface is the in-repo skill **yyx-ship** (`skills/yyx-ship/SKILL.md`
— resolves on every clone). The in-repo truth, always present and
atomic with the door:

- `whl review --help` — the manual: the spell, flags, refusals, hard rules
- `templates/pr-review/README.md` — the deep shape (cost levers: its
  ECONOMICS.md; past runs: `node scripts/review-trace.mjs`)

On machines where the user-level skill library is installed, the
ship-gate skill **yyx-ship** carries the agent-facing loop (verdict
handling, feedback division, test adoption, the re-levy law) — load it
when reviewing. Where it is absent, the two lines above ARE the
contract. One law for this manual: a dead unit re-levies the SAME
program dir, never a fresh materialization. The weekly drill:
`PR_DRILL=1 test/e2e/pr-review/run-drill.sh <checkout>`.

## The janitor (zombie watchers — `whl sweep`, every 10 min)

Orphaned `.log.watch` scripts are reaped by three seats of ONE rule
(`src/doors/watcher-sweep.ts`): every test-process exit, the test
lane's final tail, and the `whl sweep` daemon (the janitor — it
covers hard-killed runs no exit hook can clean). Spared: anything
with a live spawner, and young fixture orphans still working
(door-minted watchers are orphaned BY DESIGN — ppid 1 is normal).
Reaped: world-gone orphans and fixture orphans older than 5 minutes.

**Every kill is logged** — `<os-home>/janitor.log.jsonl`, the OS
disk's own resolution (default `~/.local/share/whitehartlane/`, the
legacy `~/.local/share/agentic-os/` while it is the only one that
exists; rotating `.1`–`.3` at 1MB). **A kill is a symptom, not
routine care**: most kills should not happen — some commission died
uncleanly. An agent finding a dead watcher reads the log entry and
traces from it: the `world` dir names the commission, the mint brief
sits beside the script (`<script>.brief`), and the notify diary
(`~/.local/state/notify/log.jsonl`) names any DM the watcher managed
to send (its `caller` field IS this script). Actors in the log:
`janitor` (the daemon), `exit-pass` (a test process), `lane-final`
(the suite tail), `pin` (a test's scoped call).

## Stop

Levied and handed back → STOP. The next event in this session is the
wake (or the user asking for status: `whl jobs` once, answer, STOP).
