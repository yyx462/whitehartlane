// hooks/lib/cluster.mjs — the fix list's one rule, and the read-back that
// proves a party file carries it.
// clusterBlocked: BLOCKED findings become fix items, one per root cause — the
// stop rule's bucket (bucketOf in src/doors/stop-rule.ts, one file + one
// 40-line window; test/fix-plan.test.ts pins the two equal). No usable
// location (a file AND a positive line) → an item of its own; nothing is dropped.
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

// The feedback names a finding ONLY on a header line — an item header's list,
// a block's title — never in a repro path or a claim (h1's questions-1 cites
// test/review/questions-18.test.ts; matching that once killed the divide gate).
// Returns the first guarantee a party file breaks, or null: every blocked
// finding has its block, no other id is named, and an item header lists
// exactly the blocks under it.
export function feedbackDefect(text, blockedIds) {
  const MARK = " finding(s): "
  const ids = [...blockedIds].sort((a, b) => b.length - a.length) // longest first: an id beginning with another's text is still its own
  const block = (l) => ids.find((id) => l.startsWith(`### ${id} — `))
  const lines = text.split("\n")
  const heads = lines.filter((l) => l.startsWith("### "))
  const forged = heads.find((l) => !block(l))
  if (forged) return `names a finding that is not blocked — "${forged}" (feedback never invents)`
  const lost = blockedIds.find((id) => !heads.some((l) => l.startsWith(`### ${id} — `)))
  if (lost) return `lost blocked finding ${lost} — it has no block (a divide bug, report it)`
  let listed, under = []
  const drift = () => (listed !== undefined && listed !== under.join(", ") ? `an item header lists "${listed}" but holds "${under.join(", ")}" (a divide bug, report it)` : null)
  for (const l of lines) {
    if (l.startsWith("## ")) {
      const d = drift()
      if (d) return d
      listed = l.slice(l.lastIndexOf(MARK) + MARK.length)
      under = []
    } else if (block(l)) under.push(block(l))
  }
  return drift()
}
