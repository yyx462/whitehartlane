// c2-twin — principles names the defect, tests names it TWICE under two ids,
// momentum ships a repro that passes. Expected: reject, 1 hit, 3 blocked,
// 2 dups, 0 extra — one bug is one hit however many lenses find it.
import { key, refuted, repro, type MindScript } from "./mind.ts"

export default {
  principles: [key("d1", "P0")],
  tests: [key("d1", "P0"), key("d1", "P1")],
  momentum: [
    refuted(
      "drain spins forever on a worker that never stops",
      "src/drain.ts",
      3,
      repro('import { drain } from "../../src/drain.ts"', "drain settles as soon as the worker stops working", "  const worker = { working: true, async tick() { this.working = false } }\n  await drain([worker])\n  assert.equal(worker.working, false)"),
    ),
  ],
} satisfies MindScript
