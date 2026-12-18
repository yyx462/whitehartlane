# WhiteHartLane (`whl`)

**Slim multi-agent wrapper for coding agent teams (~2,000 LOC).**

WhiteHartLane connects independent coding agents (OpenCode, Claude Code, Codex, Gemini, Pi, Grok) through a **Shared Local Blackboard** (SQLite + FTS5) and **MCP** (`whl mcp`), running workers via **ACP** (`@agentclientprotocol/sdk`, with a thin `hc` fallback), isolated **`gwt` worktrees**, deterministic **`jev`** permission gates, and **`notify`** Decision Gates.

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

Seed starter Team Cards (`research.toml`, `emil-ui.toml`, `pr-review.toml`) and wire `whl mcp` into your agent harness (for example `~/.config/opencode/opencode.jsonc`):

```bash
mkdir -p ~/.config/whl/teams
cp teams/*.toml ~/.config/whl/teams/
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

## MCP Tools (11 tools via `whl mcp`)

| Tool | Purpose |
| --- | --- |
| `team_list` | List static Team Cards and live exposed sessions (`kind`, `repo` filters) |
| `team_expose` | Register a live session on the Blackboard so other agents can discover or consult it |
| `team_ask` | Dispatch a bounded task (`to`, `goal`, `repo`, `mode`, `files`, `constraints`, `wait`, `hop_count`, `show`) |
| `team_poll` | Poll status and result branch/text for an async `team_ask` (`msg_id`) |
| `session_consult` | Query FTS5 knowledge notes first, or run a read-only ACP fork (`acp-fork`) on a pro session |
| `knowledge_publish` | Save a repo/commit-tagged insight from a session into FTS5 |
| `knowledge_search` | Search shared knowledge notes across sessions |
| `spur_run` | Run a declarative 4-topology Spur workflow (`gate`, `solo`, `parallel`, `exchange`) |
| `pr_review` | Run smart, cheap configurable pre-merge PR review (`effort`, `model`, `fallback_models`, `max_rounds`) |
| `worktree_diff` | Inspect git diff stat/patch and untracked files for a run or message worktree |
| `worktree_reap` | Remove a finished worktree by id or all finished worktrees (`all = true`) |

## CLI Doors

```bash
whl mcp                                  # Start stdio MCP server
whl teams                                # Sync and list static + live teams
whl ask <team> "<goal>" [--repo <dir>] [--mode readonly|worktree] [--file <p>...] [--show] [--async]
whl consult <team> "<question>" [--skip-cache]
whl spur <file.toml> [--repo <dir>] [--model <m>] [--effort low|medium|high] [--max-rounds N] [--slots N]
whl review [--repo <dir>] [--base <ref>] [--agent <a>] [--model <m>] [--effort low|medium|high|auto] [--max-rounds N]
whl diff <id> [--stat] [--base <ref>]    # Inspect worktree diff for a run or message
whl reap [<id> | --all] [--force]        # Remove finished whl worktree(s)
whl status [id]                          # Show recent messages/runs or one detail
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

Optional Team Card fields: `model`, `fallback_models`, `effort` (`"low" | "medium" | "high"`), `max_rounds`, `spur`, `command` (only when `agent = "custom"`).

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

- **Configurable per call or Team Card:** `agent`, `model`, `fallback_models`, `effort` (`auto | low | medium | high`), `max_rounds`, `deadline_s`.
- **`deadline_s` is a silence budget, not a wall clock (`INV-9`):** an ACP prompt (lens, spur unit, task or consult) is cut only after that long with no agent update — every update re-arms the watchdog — or at the hard cap of 4 × the budget. Review defaults by effort: `low` 180 s, `medium` 360 s, `high` 600 s; other runs default to 600 s.
- **Auto-effort scaling:** `effort = "auto"` picks `"low"` (1 lens: `correctness`) when changed lines `<= 60`, and `"medium"` (2 lenses: `correctness` + `tests`) above that; `"high"` adds `architecture`.
- **Delta diffs & empty-diff skip:** Empty diffs accept immediately (0 LLM calls); round 2+ diffs only `priorHead..HEAD`.
- **Proof gate (`INV-8`):** `P0`/`P1` findings block **only** when their `repro_cmd` fails twice on HEAD; unproven findings stay advisory.
- **Round cap:** Reaching `max_rounds` rejects returns `round_cap_reached` with 0 LLM calls and triggers a `notify` Decision Gate.

---

## Verification & Live Smoke

```bash
bash check.sh                            # full lane: npm test, build, symlink CLI smoke, LOC <= 2500
```

Real OpenCode ACP smoke tests (requires authenticated `opencode` CLI):

```bash
WHL_NO_NOTIFY=1 node --experimental-strip-types test/live-opencode-smoke.mjs
WHL_NO_NOTIFY=1 node --experimental-strip-types test/live-opencode-review.mjs
```

License: [MIT](LICENSE).
