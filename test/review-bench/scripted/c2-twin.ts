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
