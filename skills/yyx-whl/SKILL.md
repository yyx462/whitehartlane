---
name: yyx-whl
description: >-
  Use when delegating work to another coding agent team, running a reusable
  multi-stage workflow (spur), consulting a live or past pro agent session, or
  running a smart, cheap configurable pre-merge PR review (whl v2: MCP-first
  over ACP + SQLite Blackboard + gwt worktrees + jev permissions).
---

# yyx-whl — WhiteHartLane v2 (MCP-first multi-agent wrapper)

`whl` connects independent agent teams through a **Shared Local Blackboard**
(SQLite + FTS5) and runs workers over **ACP** (`@agentclientprotocol/sdk`, with
a thin `hc` fallback for `pi`/`grok`/`--show`), isolated **`gwt` worktrees**,
and deterministic **`jev` permission gates**.

## MCP Tools (preferred — zero CLI/TOML ceremony)

| Tool | Purpose |
| --- | --- |
| `team_list` | Discover static Team Cards (`~/.config/whl/teams/*.toml`) and live exposed sessions |
| `team_expose` | Expose your live session on the Blackboard so other agents can find or consult you |
| `team_ask` | Hand off a bounded task (`mode = "readonly" | "worktree"`, `hop_count <= 3`, `level = "thinking" | "simple"`, optional `wait`) |
| `team_poll` | Check status and result branch/text for an async `team_ask` message |
| `session_consult` | Ask shared FTS5 knowledge notes first, or fork (`acp-fork`) a pro session read-only |
| `knowledge_publish` | Save a short repo/commit-tagged insight from a pro session into FTS5. Needs a `job_id` (auto-stamped inside spawned workers; a coordinator passes it) or `unlinked: true` for a deliberate job-less note — otherwise REFUSED |
| `knowledge_search` | Search shared knowledge notes across sessions |
| `spur_run` | Run a declarative 4-topology Spur (`gate`, `solo`, `parallel`, `exchange`) |
| `pr_review` | Run smart, cheap PR review (`effort = auto|low|medium|high`, `level`, `max_rounds`, delta diff, `INV-8` proof gate) |

## CLI Doors

```bash
whl mcp                                  # stdio MCP server
whl teams                                # sync & list static + live teams
whl models                               # print the model ladders whl may use (per agent: thinking, simple)
whl ask <team> "<goal>" [--repo <dir>] [--mode readonly|worktree] [--level thinking|simple] [--file <p>...] [--show] [--async]
whl consult <team> "<question>" [--skip-cache]
whl spur <file.toml> [--repo <dir>] [--level thinking|simple] [--effort low|medium|high] [--max-rounds N] [--slots N]
whl review [--repo <dir>] [--base <ref>] [--agent <a>] [--level thinking|simple] [--effort low|medium|high|auto] [--max-rounds N]
whl status [id]
whl knowledge search "<query>" [--repo <dir>]
whl knowledge add --topic <t> --repo <r> --body <b> [--job <id>] [--unlinked]
```

## Hard Rules

- **Never name a model:** `model`, `fallback_models`, and `--model` are refused. Pass `level` (`"thinking"` for a large model, `"simple"` for a small one; default `simple` at effort `low`). The ordered ladders live in `~/.config/whl/models.toml` and whl walks them by itself — a model that fails is skipped for the next rung. When a run fails with `all N <level> models failed`, run `whl models`, fix or reorder that ladder, and rerun the same command; `whl status <runId>` shows the model each unit ran on.
- **Local stays isolated:** Writing tasks (`mode = "worktree"`) always allocate a dedicated `gwt` worktree (`whl-<runId>`); never two writers on one tree.
- **Consults stay read-only:** `session_consult` always opens in strict `readonly` mode and prefers ACP `session/fork` so the pro session's thread is never polluted.
- **No infinite loops:** `MAX_HOPS = 3` on `team_ask` and `max_rounds` on `pr_review` pause cleanly and alert the human via `notify` Decision Gate.
- **Facts block, opinions advise:** `pr_review` blocks a merge only on `P0`/`P1` findings whose `repro_cmd` fails twice on HEAD.
