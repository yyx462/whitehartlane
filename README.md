# WhiteHartLane (`whl`)

**Slim multi-agent wrapper for coding agent teams (~2,000 LOC).**

WhiteHartLane connects independent coding agents (OpenCode, Claude Code, Codex, Gemini, Pi, Grok, Antigravity) through a **Shared Local Blackboard** (SQLite + FTS5) and **MCP** (`whl mcp`), running workers via **ACP** (`@agentclientprotocol/sdk`, with a thin `hc` fallback), isolated **`gwt` worktrees**, deterministic **`jev`** permission gates, and **`notify`** Decision Gates. Every run names a model **level**, never a model id; the ordered ladders live in one file (`~/.config/whl/models.toml`).

---

## Architecture — Shared Local Blackboard

```mermaid
flowchart LR
  subgraph Local["Local per repo / per task"]
    A["Calling Agent (any MCP harness)"]
    W["Isolated gwt worktree (mode=worktree)"]
  end

  subgraph Blackboard["Shared Local Blackboard (~/.local/share/whl/whl.db)"]
    T["Team Cards + Live Sessions"]
    Q["Task Mailbox (MAX_HOPS = 3)"]
    K["Knowledge Notes (SQLite FTS5)"]
  end

  subgraph Runtime["ACP Runtime + Safety Gates"]
    ACP["ACP Agent / HcRuntime"]
    J["Team Card Roots + JEV Gate"]
    N["notify Decision Gate"]
  end

  A -->|"MCP: team_ask / session_consult"| Blackboard
  Blackboard -->|"read-only ACP fork"| ACP
  Blackboard -->|"mode=worktree -> gwt spawn"| W
  ACP <-->|"requestPermission"| J
  Blackboard -->|"hop cap / async fail"| N
```

- **Local stays isolated:** Code edits never cross repos implicitly. `mode = "worktree"` allocates a fresh `gwt` worktree (`whl-<runId>`).
- **Pro-session knowledge without pollution:** `session_consult` searches FTS5 knowledge notes first (0 tokens) and only forks/loads a pro session in strict `readonly` mode (`acp-fork`), caching the answer back into FTS5.
- **No infinite loops:** `team_ask` enforces `MAX_HOPS = 3` and `pr_review` enforces `max_rounds`, alerting you via `notify` when human judgment is needed.

---

## Install & Wire Up

Requires **Node >= 22.5** (tested on Node 24) with `node:sqlite`.

```bash
git clone https://github.com/yyx462/whitehartlane
cd whitehartlane
npm ci && npm run build
ln -sf "$PWD/bin/whl" ~/.local/bin/whl
whl --version
```

Seed starter Team Cards (`research.toml`, `emil-ui.toml`, `pr-review.toml`) and the model ladders, and wire `whl mcp` into your agent harness (for example `~/.config/opencode/opencode.jsonc`):

```bash
mkdir -p ~/.config/whl/teams
cp teams/*.toml ~/.config/whl/teams/
cp models.toml ~/.config/whl/models.toml   # then edit the orders — whl runs nothing until this file exists
```

```jsonc
{
  "mcp": {
    "whl": {
      "type": "local",
      "command": ["/Users/<you>/.local/bin/whl", "mcp"]
    }
  }
}
```

---

## MCP Tools (12 tools via `whl mcp`)

| Tool | Purpose |
| --- | --- |
| `team_list` | List static Team Cards and live exposed sessions (`kind`, `repo` filters) |
| `team_expose` | Register a live session on the Blackboard so other agents can discover or consult it |
| `team_ask` | Dispatch a bounded task (`to`, `goal`, `repo`, `agent`, `mode`, `files`, `constraints`, `wait`, `hop_count`, `show`, `level`, `job_id`, `job_type`) |
| `team_poll` | Supervise one or more async `team_ask` workers (`msg_id` / `msg_ids`, `wait_s`) with live tool activity & stall warnings |
| `team_abort` | Kill a stalled/off-track worker (`id`, `reason`) while preserving partial progress & worktree |
| `session_consult` | Query FTS5 knowledge notes first, or run a read-only ACP fork (`acp-fork`) on a pro session |
| `knowledge_publish` | Save a repo/commit-tagged insight from a session into FTS5 |
| `knowledge_search` | Search shared knowledge notes across sessions |
| `spur_run` | Run a declarative 4-topology Spur workflow (`gate`, `solo`, `parallel`, `exchange`) |
| `pr_review` | Run smart, cheap configurable pre-merge PR review (`effort`, `level`, `max_rounds`) |
| `worktree_diff` | Inspect git diff stat/patch and untracked files for a run or message worktree |
| `worktree_reap` | Remove a finished worktree by id or all finished worktrees (`all = true`) |

## CLI Doors

```bash
whl mcp                                  # Start stdio MCP server
whl teams                                # Sync and list static + live teams
whl models                               # Print the model ladders whl may use (per agent: thinking, simple)
whl ask <team> "<goal>" [--repo <dir>] [--agent <a>] [--mode readonly|worktree] [--level thinking|simple] [--file <p>...] [--job <id>] [--type solo|partners|seminar|council|gantt|pr-review|custom] [--show] [--async]
whl consult <team> "<question>" [--skip-cache]
whl spur <file.toml> [--repo <dir>] [--level thinking|simple] [--effort low|medium|high] [--max-rounds N] [--slots N]
whl review [--repo <dir>] [--base <ref>] [--agent <a>] [--level thinking|simple] [--effort low|medium|high|auto] [--max-rounds N]
whl diff <id> [--stat] [--base <ref>]    # Inspect worktree diff for a run or message
whl reap [<id> | --all] [--force]        # Remove finished whl worktree(s)
whl status [id]                          # Show recent messages/runs or one detail
whl abort <id> [--reason <text>]         # Stop a live worker, preserving partial progress & worktree
whl knowledge search "<query>" [--repo <dir>]
whl knowledge add --topic <t> --repo <r> --body <b>
```

---

## Team Cards (`~/.config/whl/teams/*.toml`)

Unknown fields are refused at load (`INV-2`). Example `~/.config/whl/teams/emil-ui.toml`:

```toml
name = "emil-ui"
description = "UI polish, animation, and component craft"
agent = "opencode"
skills = ["@emil-design-eng", "@animate"]
roots = ["~/.vista"]
mode = "worktree"
```

Optional Team Card fields: `level` (`"thinking" | "simple"`), `effort` (`"low" | "medium" | "high"`), `max_rounds`, `spur`, `command` (only when `agent = "custom"`), `disabled` (boolean; on the `pr-review` card it switches `pr_review` to an explicit, recorded bypass).

## Jobs (`job_id` / `job_type`)

Every run row carries a job. `job_id` is `YYYYMMDD-HHMMSS-<slug>` (e.g. `20261224-153000-fix-modal`): local time, then 3..24 chars of `[a-z0-9-]` starting with a letter or digit, saying what the job does. A caller's `--job` / `job_id` must already match that contract, and its slug may be neither a generic word (`worker`, `research`, `reviewer`, `test`, `job`, `task`, `spur`, `default`, `history`) nor a static Team Card's name (`pr-review` only when the job *is* a `pr-review`). Omit it and `whl` mints one — `team_ask` from the goal (`@skills` dropped), a spur from `[spur].name`, `pr_review`'s own rows (bypass, empty diff, round cap) as `…-pr-review`, `session_consult` from the question — so a standalone run reads as `20261224-153000-check-diff`, never a bare run id. `job_type` is one of `solo` (default when `job_id` is omitted), `custom` (default with an explicit `job_id`), `partners`, `seminar`, `council`, `gantt`, `pr-review`; `history` is reserved for rows written before types existed. A spur mints one job id from `[spur].name` (`type = "..."` optional) and stamps it on the parent row and every `spur-unit` child, so `acp-board` groups them. One owner: `src/jobs.ts` (`INV-3`).

---

## Model Ladders (`~/.config/whl/models.toml`)

`whl` never takes a model id: `--model`, `model =`, and `fallback_models =` are refused at every door (`INV-10`). A run names a **level** instead and the ordered ladder for that level comes from one file:

```toml
[agents.opencode]
thinking = ["zhipuai-coding-plan/glm-5.4", "zai-coding-plan/glm-5.4", "xai/grok-4.7"]   # large model, first choice first
simple    = ["zhipuai-coding-plan/glm-5.3-flash", "zai-coding-plan/glm-5.3-flash"]     # small model
```

- **Levels:** `thinking` for large models, `simple` for small ones. Default: `simple` when `effort = "low"`, else `thinking`. A caller may pin one — `--level`, the `level` argument of `team_ask` / `spur_run` / `pr_review`, `[spur].level`, a Team Card's `level`, or per `[[stage]]` / unit / member (the most specific wins).
- **Harnesses & profiles:** `grok` (`grok agent stdio`) and `agy` (`agy acp`) run natively over ACP like `opencode`. Multiple model ladders for one harness use `<harness>:<profile>` tables (e.g. `[agents."opencode:minimax"]`) and can be selected per `team_ask` / `whl ask` (`agent` / `--agent`) or per spur `[[stage]]`, unit, or member.
- **The walk:** a rung that fails to start, or whose prompt dies (timeout, provider error), is skipped for the next rung of the same level; every skip is a `model_fallback` event and every start a `model` event (model, level, session id) on the Blackboard. A restarted session meets its brief again before the retried prompt.
- **The model is really set, or the rung fails:** over ACP whl sets it with `session/set_config_option` (falling back to `session/set_model`); an id the agent rejects is a failed rung, and an agent that offers neither call never starts a session. A custom command under `--show` / `--keep` runs as written, so it cannot take a ladder model and is refused.
- **Honest exhaustion:** when every rung fails the run fails with a reason that lists them all (`… — see: whl models`). A result carries `modelsUsed`.
- **Fail closed:** no file, an unknown agent, or a malformed table stops the run before any session starts; `whl models` prints what `whl` loaded (or exactly what is wrong). `WHL_MODELS` points at another file (tests, CI).

---

## Declarative Spurs (`spur.toml`)

One unified engine (`src/spur.ts`) supports four stage topologies executed sequentially:

- `gate`: runs a shell command (`run`) — fails the chain on non-zero exit (`INV-4`).
- `solo`: one ACP session with optional in-session `check` (1 live revise round on red, `INV-1`).
- `parallel`: bounded-concurrency (`slots`) worker pool with `min_effort` filtering.
- `exchange`: multi-member turn relay (`TO:<member>:`, `STOP:`) with in-session `check` before teardown.

---

## Smart & Cheap `pr_review`

`pr_review` (`src/review.ts`) is built on `runSpur` and tuned to keep token spend low:

- **Configurable per call or Team Card:** `agent`, `level`, `effort` (`auto | low | medium | high`), `max_rounds`, `deadline_s`.
- **`deadline_s` is a silence budget, not a wall clock (`INV-9`):** an ACP prompt (lens, spur unit, task or consult) is cut only after that long with no agent update — every update re-arms the watchdog — or at the hard cap of 4 × the budget. Review defaults by effort: `low` 180 s, `medium` 360 s, `high` 600 s; other runs default to 600 s.
- **Every lens brief carries a time budget (`INV-12`):** read the diff once, at most 2 repros each run once on HEAD, note a finding the moment its repro fails, then answer and stop. The v1 rail measured the line at 23 → 7 min (#321); on one 167-line diff with one run each on v2, the budgetless brief took 1023 s and the budgeted one 514 s.
- **Auto-effort scaling:** `effort = "auto"` picks `"low"` (1 lens: `correctness`) when changed lines `<= 60`, and `"medium"` (2 lenses: `correctness` + `tests`) above that; `"high"` adds `architecture`.
- **Delta diffs & empty-diff skip:** Empty diffs accept immediately (0 LLM calls); round 2+ diffs only `priorHead..HEAD`.
- **Proof gate (`INV-8`):** `P0`/`P1` findings block **only** when their `repro_cmd` fails twice on HEAD; unproven findings stay advisory.
- **Round cap:** Reaching `max_rounds` rejects returns `round_cap_reached` with 0 LLM calls and triggers a `notify` Decision Gate.
- **Explicit bypass, never a silent one:** a `pr-review` card with `disabled = true` (or `WHL_REVIEW_BYPASS=1`) skips the lenses entirely — no git, no lens, 0 LLM calls — and returns `accept` carrying `reason: "pr_review bypassed (disabled)"`, a `done` review run typed `pr-review`, and a `review_bypassed` event naming which switch fired. The bypass is on the Blackboard, so it never passes for a real review (`INV-4`).

---

## Verification & Live Smoke

```bash
bash check.sh                            # full lane: typecheck, npm test, build, symlink CLI smoke, LOC <= CAP in check.sh
```

Real OpenCode ACP smoke tests (requires authenticated `opencode` CLI):

```bash
WHL_NO_NOTIFY=1 node --experimental-strip-types test/live-opencode-smoke.mjs
WHL_NO_NOTIFY=1 node --experimental-strip-types test/live-opencode-review.mjs
```

License: [MIT](LICENSE).
