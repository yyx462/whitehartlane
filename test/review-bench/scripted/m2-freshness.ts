// m2-freshness — principles names defect A (the twin path left on the old
// rule), tests names defect B (the double-counted hit): two root-cause windows,
// two hits, coverage 1.
import { key, type MindScript } from "./mind.ts"

export default {
  principles: [key("d1", "P0")],
  tests: [key("d2", "P1")],
} satisfies MindScript
