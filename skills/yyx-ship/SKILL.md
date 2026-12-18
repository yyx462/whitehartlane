---
name: yyx-ship
description: >-
  Run pre-merge adversarial PR review (`pr_review` MCP tool or `whl review`)
  with configurable effort, level, and max_rounds, fix proven
  findings, and merge via `gwt` once accepted. Triggers: "ship this PR",
  "review then merge", "run pr-review".
---

# yyx-ship — WhiteHartLane v2 Ship Gate

1. **Run `pr_review`** (MCP tool `pr_review`, or CLI `whl review --repo <dir>`):
   - Configure `effort` (`auto | low | medium | high`), `level` (`thinking | simple` — never a model id; ladders live in `~/.config/whl/models.toml`), and `max_rounds` (default `2`) as needed.
   - `effort = "auto"` scales lenses automatically (`<= 60` changed lines → `low` / 1 lens; larger diffs → `medium` / 2 lenses).
   - Round 2+ automatically reviews only the delta diff since the last judged `headSha`.
2. **Handle the verdict:**
   - `accept`: zero `P0`/`P1` findings had a twice-failing `repro_cmd` (`INV-8`). Proceed to merge via `gwt merge` (or GitHub merge).
   - `reject`: fix every proven `blocking` finding, adopt its repro test into the repo's suite, commit, and re-run `pr_review`.
   - `round_cap_reached`: `max_rounds` rejections reached (with a `notify` Decision Gate alert). Stop and ask the owner rather than overriding blindly.
