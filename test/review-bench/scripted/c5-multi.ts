// c5-multi — two defects, one found. Expected: reject, 1 hit, coverage 0.5:
// a review that stops at the first bug scores half, never full.
import { key, type MindScript } from "./mind.ts"

export default {
  principles: [key("d1", "P0")],
} satisfies MindScript
