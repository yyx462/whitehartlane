---
name: yyx-ship
description: >-
  The ship gate's trigger surface, IN-REPO: run the adversarial
  pre-merge review rail on a branch/PR, handle the verdict (accept →
  merge; reject → targeted fixes + test adoption; dead lens →
  re-levy), and iterate until accept — at most [stop] max_rounds
  rejected rounds (default 2), then the overrule door at the judged
  head or the owner.
  Triggers: "ship this PR",
  "review then merge", "run the review rail", a review job woke with
  a verdict. The user-level yyx-ship skill (when installed) is this
  same gate; on machines without it, this file and the door's own
  manual are the contract.
---

# yyx-ship — the ship gate (in-repo trigger surface)

The contract for THIS repo's rail, always present and atomic with the
door:

1. `whl review --help` — the manual: the spell, flags, refusals,
   hard rules (re-levy law, model-pin law, adoption contract)
2. `templates/pr-review/README.md` — the deep shape (cost levers:
   its ECONOMICS.md)
3. the user-level **yyx-ship** skill, when the skill library is
   installed — the same loop, carried across machines

The loop: review → reject → divide feedback → fix + adopt tests →
re-review → accept → merge. A dead unit re-levies the SAME program
dir, never a fresh materialization. If the door refuses because the
killed run's Job still reads running (a SIGKILL leaves it that way):
`whl sweep` orphans the dead run, then re-levy.

The loop is capped at `[stop] max_rounds` rejected rounds in a row
(default 2, the BASE commit's `review-gate.toml`): the last allowed
round's reject says so, and the next `whl review` levy is refused —
overrule at the last judged head (`whl ship <repo> --pr <n>
--overrule <file.json>`), or ask the owner. `--force` does not lift the
cap; the owner's `--extra-round` buys ONE more round, on record — after
that round rejects too, only the overrule door or the owner raising
`max_rounds` on the trunk remains. A fix pushed after the cap cannot be
re-reviewed yet.
