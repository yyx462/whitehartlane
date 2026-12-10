// hooks/lib/cluster.mjs — the fix list's one rule: BLOCKED findings become fix
// items, one per root cause — the stop rule's bucket (bucketOf in
// src/doors/stop-rule.ts, one file + one 40-line window; test/fix-plan.test.ts
// pins the two equal). No usable location (a file AND a positive line) → an
// item of its own; nothing is dropped.
import { normalize } from "node:path"

const RANK = ["P0", "P1", "P2", "P3"]
const rank = (s) => (RANK.includes(s) ? RANK.indexOf(s) : RANK.length)
const cmp = (x, y) => (x < y ? -1 : x > y ? 1 : 0) // code units, never the locale: the same plan on every machine
const fileOf = (b) => {
  const raw = String(b.location?.file ?? "").trim()
  return raw ? normalize(raw) : ""
}
const lineOf = (b) => Number(b.location?.line_start)
const usable = (b) => fileOf(b) !== "" && Number.isFinite(lineOf(b)) && lineOf(b) > 0

export const bucketOf = (b) => {
  const file = (b.location?.file ?? "?").split("/").pop() ?? "?"
  return `${file}:${Math.floor((b.location?.line_start ?? 0) / 40)}`
}

export function clusterBlocked(blocked) {
  const groups = new Map()
  for (const b of blocked ?? []) {
    const bucket = usable(b) ? bucketOf(b) : null
    const key = bucket ?? b // an unusable finding shares its item with nobody
    if (!groups.has(key)) groups.set(key, { bucket, members: [] })
    groups.get(key).members.push(b)
  }
  const items = [...groups.values()].map((g) => {
    const anchor = g.members.filter(usable).sort((x, y) => lineOf(x) - lineOf(y))[0] ?? g.members[0]
    return {
      bucket: g.bucket,
      severity: g.members.map((b) => b.severity).sort((x, y) => rank(x) - rank(y))[0],
      file: fileOf(anchor),
      line: usable(anchor) ? lineOf(anchor) : 0,
      findings: g.members.map((b) => b.id),
      claims: g.members.map((b) => b.claim ?? ""),
      fix_guarantees: g.members.map((b) => b.fix_guarantee ?? null),
      repros: g.members.map((b) => b.repro ?? null),
    }
  })
  const late = (it) => (it.line > 0 ? 0 : 1)
  items.sort((a, b) => rank(a.severity) - rank(b.severity) || late(a) - late(b) || cmp(a.file, b.file) || a.line - b.line || cmp(String(a.bucket), String(b.bucket)))
  return items.map((it, i) => ({ item: `F${i + 1}`, ...it }))
}
