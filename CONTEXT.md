# WhiteHartLane v2 — Glossary

- **Blackboard**: The shared local SQLite + FTS5 database (`~/.local/share/whl/whl.db`, overridable via `WHL_DB` / `WHL_HOME`) holding `teams`, `messages`, `runs`, `events`, and searchable `knowledge` notes.
- **Team Card**: A strict TOML config in `~/.config/whl/teams/*.toml` (or `.whl/teams/*.toml`) declaring a specialist team's `name`, `description`, `agent`, optional `model`/`fallback_models`/`effort`/`max_rounds`, `skills`, `roots`, `mode`, and optional `spur`. Unknown fields are refused (`INV-2`).
- **ACP Runtime**: Primary worker runtime (`src/runtime.ts`) using `@agentclientprotocol/sdk` (`ClientSideConnection`, `ndJsonStream`) to drive OpenCode, Claude, Codex, and Gemini over structured JSON-RPC with live `requestPermission` interception.
- **HcRuntime**: Thin ~90-line fallback runtime in `src/runtime.ts` using `hc` for agents without native ACP (`pi`, `grok`) or when `--show` is requested.
- **Worktree Mode (`mode = "worktree"`)**: Write-safe execution mode where `dispatchTask` allocates an isolated `gwt` worktree (`whl-<runId>`) before running the target agent so two writers never share one tree.
- **Readonly Mode (`mode = "readonly"`)**: Inspection mode where `evaluatePermission` denies all write operations and no worktree is needed.
- **Session Consult (`session_consult`)**: Two-speed knowledge lookup (`src/consult.ts`): queries FTS5 `knowledge` notes first (0 tokens), or asks a live/recent pro session via strict `readonly` ACP `session/fork` (`acp-fork`, falling back to `acp-load` or `fresh-readonly`) and caches the answer back to FTS5.
- **Decision Gate**: Human escalation (`src/notify.ts` calling `notify` with `--problem` dedup latch) triggered when `team_ask` exceeds `MAX_HOPS = 3`, an async background run fails, or `pr_review` hits `max_rounds`.
- **Spur**: A declarative sequential multi-stage workflow (`src/spur.ts`) combining `gate`, `solo`, `parallel`, and `exchange` topologies with effort filtering, model fallback, and live-session `check` revise rounds (`INV-1`).
- **Proof Gate (`INV-8`)**: `pr_review`'s merge decision rule (`src/review.ts`): `P0`/`P1` findings block only when `repro_cmd` fails twice on HEAD; unproven, passing, flaky, and `P2`/`P3` findings remain advisory.
- **`v1.0.0`**: Annotated git tag preserving the final v1 codebase before the v2 rewrite.
