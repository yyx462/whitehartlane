// a pin, not an approval: the rail ACCEPTS this PR with both defects on board — ADR 0018
import { key, type MindScript } from "./mind.ts"

export default {
  tests: [key("d1", "P1")],
} satisfies MindScript
