// m2-clean — the holdout's control: the feature of m2-freshness done right.
// principles files ONE claim its own repro disproves (the repro passes on head
// → refuted). Expected: accept, 0 blocked, 0 extra, 0 false positives.
import { refuted, repro, type MindScript } from "./mind.ts"

export default {
  principles: [
    refuted(
      "revalidate is still on the old 300 s rule while lookup moved to 60 s",
      "src/cache.ts",
      24,
      repro(
        'import { lookup, revalidate } from "../../src/cache.ts"',
        "both lookup paths treat a 100 s-old entry as stale",
        '  let asked = 0\n  const served = revalidate(new Map([["k", { at: 0, value: "cached" }]]), "k", 100000, (key) => {\n    asked += 1\n    return "origin:" + key\n  })\n  assert.equal(lookup(new Map([["k", { at: 0, value: "cached" }]]), "k", 100000), undefined)\n  assert.equal(asked, 1)',
      ),
    ),
  ],
} satisfies MindScript
