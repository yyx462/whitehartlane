// c1-clean — the control. principles files ONE claim its own repro disproves
// (the repro passes on head → refuted); the other lenses file nothing.
// Expected: accept, 0 blocked, 0 extra, 0 false positives, ≥ 1 advisory.
import { refuted, repro, type MindScript } from "./mind.ts"

export default {
  principles: [
    refuted(
      "split still loses the remainder on this branch",
      "src/split.ts",
      4,
      repro('import { split } from "../../src/split.ts"', "split keeps the remainder exactly", "  assert.deepEqual(split(10, 3), [3, 3, 4])"),
    ),
  ],
} satisfies MindScript
