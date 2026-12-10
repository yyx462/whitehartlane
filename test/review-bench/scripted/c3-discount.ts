// c3-discount — tests names the defect AND one P1 whose repro file was never
// written (bogus: an advisory, never a block). Expected: reject, 1 hit,
// 1 blocked, 0 dups, 0 extra.
import { bogus, key, type MindScript } from "./mind.ts"

export default {
  tests: [key("d1", "P0"), bogus("total rounds the discounted sum down to whole yuan", "src/total.ts", 4, "P1")],
} satisfies MindScript
