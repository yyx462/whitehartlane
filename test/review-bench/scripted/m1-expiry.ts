// m1-expiry — tests names defect A (the new expiry module) and nothing else.
// PIN, not approval: the repro statically imports a module that does not exist
// on the base, so prove cannot classify it (base-infra advisory) and the rail
// ACCEPTS a PR that carries two defects. See the pin's test in
// test/review-bench.test.ts before reading this accept as a clean bill.
import { key, type MindScript } from "./mind.ts"

export default {
  tests: [key("d1", "P1")],
} satisfies MindScript
