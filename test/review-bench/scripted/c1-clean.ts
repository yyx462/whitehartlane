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
