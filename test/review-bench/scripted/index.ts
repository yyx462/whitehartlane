// scripted/index.ts — the rehearsal's cast: one mind script per seeded/control
// case, and the old rail's real verdict.json per history case and per loop
// round (copied whole, never edited — the rehearsal does not re-run a
// 30-minute round to score it).
import c1 from "./c1-clean.ts"
import c2 from "./c2-twin.ts"
import c3 from "./c3-discount.ts"
import c5 from "./c5-multi.ts"
import m1 from "./m1-expiry.ts"
import m2clean from "./m2-clean.ts"
import m2 from "./m2-freshness.ts"
import type { MindScript } from "./mind.ts"

export type { Spec } from "./mind.ts"

export const MINDS: Record<string, MindScript> = {
  "c1-clean": c1,
  "c2-twin": c2,
  "c3-discount": c3,
  "c5-multi": c5,
  "m1-expiry": m1,
  "m2-clean": m2clean,
  "m2-freshness": m2,
}

export const CANNED: Record<string, string> = {
  "h1-ship-gate": "h1-ship-gate.verdict.json",
  "h2-prompted-stamp": "h2-prompted-stamp.verdict.json",
  "h3-review-gate": "h3-review-gate.verdict.json",
  "l1-prompted-stamp#r1": "l1-prompted-stamp.r1.verdict.json",
  "l1-prompted-stamp#r2": "h2-prompted-stamp.verdict.json", // round 2 IS h2's head: the same real verdict
}
