# ADR 0021 — a model is chosen by one file, never by a caller

Date: 2026-12-18 · Ships: PR "feat(models): one global ladder, levels instead of model ids" ·
Amends: the v2 rewrite (PR #329), which dropped v1's global model policy

## Decision

No door into `whl` accepts a model id any more. A caller names a **level**
and the ordered **ladder** behind that level comes from one operator file.

- **Levels are two:** `thinking` (a large model) and `simple` (a small one).
  The default follows effort — `simple` at `effort = "low"`, `thinking`
  otherwise. A caller may pin one wherever `model` used to be allowed:
  `--level` / the `level` argument, `[spur].level`, a Team Card's `level`,
  and per `[[stage]]`, unit, or member; the most specific wins.
- **The file:** `~/.config/whl/models.toml` (or `$WHL_MODELS`), one
  `[agents.<name>]` table per agent, each carrying both levels as non-empty
  arrays of that agent's own model ids, first choice first. `models.toml` in
  the repo is the seed an operator copies and edits; `whl` never reads it.
  Unknown sections, unknown keys, a missing level, and an unknown agent all
  stop the run before any session starts. `whl models` prints what loaded.
- **The walk (`ladderWorker`, `src/models.ts`):** a rung that fails to
  start, or whose prompt dies (silence timeout, hard cap, transport error),
  is skipped for the next rung of the same level. The failed session is
  stopped, the next one is opened, and a retried prompt meets the worker's
  brief again (`brief` + `-----` + the prompt) unless the text already
  carries it. Each start is a `model` event (model, level, session id),
  each skip a `model_fallback` event; a result carries `modelsUsed`. When
  every rung fails the run fails with a reason that lists them all.
- **Refusal is one function:** `refuseDirectModels` walks any request or
  spec and throws on a `model` or `fallback_models` key at any depth. It
  backs the CLI (`--model`), the three MCP tools, both TOML parsers, and
  inline spur specs.
- **`team_ask` gets the ladder too**, and `session_consult` stops passing a
  model: a consult forks the pro session and rides the model that session
  already runs on.
- **`agy` (Antigravity) is an agent** (`agy acp`), and `grok` now receives
  the model it is given (`grok --model`); before, both ids for `grok` were
  accepted and dropped.
- **The model is set with `session/set_config_option`, falling back to
  `session/set_model`, and a failure is a failed rung.** Before, the only
  call was `unstable_setSessionModel` with its error swallowed.

## Why

- **The escape (2026-12-18).** A spur being migrated from v1 to v2 pinned
  `model = "zhipuai-coding-plan/glm-5.3"` and its own `fallback_models` in
  four `spur.toml` files — the old global ladder copied into every spur,
  with the previous model first. The owner found a dry run on glm-5.3 by
  accident. Across the Blackboard's first 41 runs, 0 carried a model id and
  the ladder had fired 0 times, so nothing could have shown it.
- **v1's global policy died in the rewrite.** `models.local.toml` describes
  a global `[fallback]` order with per-spur and per-run layers; no v2 code
  reads it. The decision "which model now" had three owners
  (`spur.ts`, `review.ts`, `dispatcher.ts`) — itself a finding under INV-3.
- **A start-only ladder never fired because models rarely fail at start.
  The bigger hole was that the model was never set at all:** opencode's ACP
  answers `"Method not found": session/set_model` to the one call the
  runtime made, and the runtime swallowed it (a protocol-only probe on
  2026-12-18: `session/set_config_option` succeeds and confirms
  `currentValue`, an unknown id returns `Invalid params: model not found`).
  So every model whl had ever "asked for" on opencode was ignored, and the
  session ran on opencode's own default. A ladder on top of that would be a
  no-op that reports the model it asked for, not the one that ran — hence
  the call is made, its failure is a failed rung, and an agent with neither
  call fails closed instead of running on a model nobody chose. 27 of the
  first 32 failed runs were prompts that timed out mid-flight, which is why
  the walk wraps the prompt too.
- **Levels, not ids, because ids are per agent and per operator.** The same
  model is `zhipuai-coding-plan/glm-5.4` to opencode and `zai-coding-cn/glm-5.4`
  to pi; which pools an operator pays for is not a spur author's business. A
  caller's honest question is "how hard does this need to think".
- **Fail closed, with a seed, because a built-in default ladder is a model
  id by another name** — one the operator could not edit without a code
  change. The seed keeps a fresh install one copy away.
- **Two levels because that is the distinction the owner asked for** (a
  large model for thinking, a small one for simple jobs). A third tier is a
  new decision, not a longer enum.

## Consequences

- **Breaking at every door.** `--model`, `model =`, and `fallback_models`
  are refused with a message that names the file. The four mars spur files
  must lose their two model lines; `modelsUsed` replaces `modelUsed` and
  `ReviewResult.model`; Team Cards take `level` (the `teams` table gains a
  `level` column; old `model`/`fallback_models_json` columns stay, unused).
- **Nothing runs until the file exists.** A machine without
  `~/.config/whl/models.toml` refuses every `ask`, `spur`, `review`, and
  MCP call with the shape to create.
- **A retried unit can take up to ladder-length × its budget.** Each rung
  gets a fresh silence budget (INV-9 is untouched) — the price of walking
  past a dead rung instead of failing on it.
- **A rung whose id the agent rejects fails at start** (both `opencode acp`
  and `agy acp` answer a real error). An agent that offers neither
  `session/set_config_option` nor `session/set_model` fails closed; so does
  a custom command under `--show` / `--keep`, which runs as written. This
  PR carries the call switch that open PR #335 also carries — expect a
  small, identical-in-spirit conflict there on `src/runtime.ts`.
- **`claude-agent-acp` and `codex-acp` are not installed on the machine the
  seed was written on**, so those two agents reach their ladder only through
  `--show` / `--keep` there.
- **Not here, on purpose:** an agent ladder (try the next agent when a
  whole ladder is down — briefs and skills do not port across agents), and
  a quality-triggered walk (a red `check` keeps its one revise round). Both
  are separate decisions.
