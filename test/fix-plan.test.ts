// test/fix-plan.test.ts — the fix list (templates/pr-review/hooks/lib/cluster.mjs
// + hooks/divide.sh). The rail filed drill case c2's ONE bug 8–9 times and
// nothing merged it, so the fixer re-read one bug many times. Now the BLOCKED
// findings reach the fixer as ONE ordered list, an item per root cause:
//   1. clusterBlocked — the clustering, the order, the finding with no usable
//      location (an item of its own, never dropped)
//   2. writer≡reader — the item key IS the stop rule's bucket, finding for finding
//   3. the real divide.sh on a canned verdict — a valid plan, every blocked id
//      under exactly one item and mapped once in MAP.md, verdict.json untouched
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { bucketOf as stopBucketOf } from "../src/doors/stop-rule.ts"
import { bucketOf, clusterBlocked } from "../templates/pr-review/hooks/lib/cluster.mjs"

type Blocked = { id: string; lens?: string; severity?: string; claim?: string; location?: { file?: string; line_start?: number }; fix_guarantee?: string; repro?: { test_path: string } }
type Item = { item: string; bucket: string | null; severity: string; file: string; line: number; findings: string[]; claims: string[]; fix_guarantees: (string | null)[]; repros: unknown[] }
const f = (id: string, file?: string, line_start?: number, over: Partial<Blocked> = {}): Blocked => ({
  id,
  severity: "P1",
  claim: `claim of ${id}`,
  ...(file === undefined ? {} : { location: { file, ...(line_start === undefined ? {} : { line_start }) } }),
  ...over,
})
const seats = (items: Item[]) => items.map((it) => [it.item, it.severity, it.file, it.line, it.findings])
const KEYS = ["item", "bucket", "severity", "file", "line", "findings", "claims", "fix_guarantees", "repros"]

// drill c2's receipt: ONE planted bug in a 17-line diff, filed nine times by four lenses — under three spellings of one file
const nine = ["principles", "tests", "momentum", "questions"].flatMap((lens, i) =>
  Array.from({ length: [2, 3, 2, 2][i] }, (_, k) => {
    const n = k + 1
    const id = `${lens}-${n}`
    return f(id, ["src/stop.ts", "./src/stop.ts", "src/x/../stop.ts"][n % 3], 3 + n, {
      lens,
      severity: i === 0 && n === 1 ? "P0" : "P1",
      fix_guarantee: n === 1 ? `stop settles only once no worker is working (${id})` : undefined,
      repro: { test_path: `test/review/${id}.test.ts` },
    })
  }),
)
const drain = f("questions-9", "src/drain.ts", 45, { lens: "questions", severity: "P0", claim: "the drain path spins forever on a worker that never stops", repro: { test_path: "test/review/questions-9.test.ts" } })

test("clusterBlocked: one bug filed by four lenses is ONE item — the stop rule's window is the seam", () => {
  const [item, ...rest] = clusterBlocked(nine)
  assert.equal(rest.length, 0, "nine findings, one bug: ONE item")
  assert.deepEqual(Object.keys(item), KEYS)
  assert.equal(item.item, "F1")
  assert.equal(item.bucket, "stop.ts:0")
  assert.equal(item.severity, "P0", "an item is as severe as its worst finding")
  assert.deepEqual([item.file, item.line], ["src/stop.ts", 4], "anchored on its smallest line, the file normalized")
  assert.deepEqual(item.findings, nine.map((b) => b.id), "the verdict's order inside the item")
  assert.deepEqual(item.claims, nine.map((b) => b.claim))
  assert.deepEqual(item.fix_guarantees, nine.map((b) => b.fix_guarantee ?? null))
  assert.deepEqual(item.repros, nine.map((b) => b.repro ?? null))

  // the seam is the window: 39 and 40 are two root causes, 40 and 79 one — and another file is another cause
  const seam = clusterBlocked([f("a-1", "src/a.ts", 39), f("a-2", "src/a.ts", 40), f("a-3", "src/a.ts", 79), f("a-4", "src/a.ts", 80), f("b-1", "src/b.ts", 40)])
  assert.deepEqual(seam.map((it) => [it.bucket, it.findings]), [["a.ts:0", ["a-1"]], ["a.ts:1", ["a-2", "a-3"]], ["a.ts:2", ["a-4"]], ["b.ts:1", ["b-1"]]])
})

test("clusterBlocked: worst first, then file, then line — the F numbers follow that order", () => {
  const items = clusterBlocked([f("tests-1", "src/b.ts", 100), f("principles-1", "src/z.ts", 900, { severity: "P0" }), f("momentum-1", "src/a.ts", 500), f("questions-1", "src/a.ts", 100), f("principles-2", "src/a.ts", 100)])
  assert.deepEqual(seats(items), [
    ["F1", "P0", "src/z.ts", 900, ["principles-1"]],
    ["F2", "P1", "src/a.ts", 100, ["questions-1", "principles-2"]],
    ["F3", "P1", "src/a.ts", 500, ["momentum-1"]],
    ["F4", "P1", "src/b.ts", 100, ["tests-1"]],
  ])
  // a P0 filed LAST still lifts its item to the front
  assert.deepEqual(seats(clusterBlocked([f("a-1", "src/a.ts", 5), f("z-1", "src/z.ts", 5, { severity: "P0" })])).map((s) => s[4]), [["z-1"], ["a-1"]])
})

test("clusterBlocked: a finding with no usable location is an item of its own — never merged, never dropped", () => {
  const blocked = [f("a-1"), f("a-2", "", 5), f("a-3", "src/b.ts"), f("a-4", "src/b.ts", 0), f("b-1", "src/b.ts", 100)]
  const items = clusterBlocked(blocked)
  assert.deepEqual(seats(items), [
    ["F1", "P1", "src/b.ts", 100, ["b-1"]],
    ["F2", "P1", "", 0, ["a-1"]],
    ["F3", "P1", "", 0, ["a-2"]],
    ["F4", "P1", "src/b.ts", 0, ["a-3"]],
    ["F5", "P1", "src/b.ts", 0, ["a-4"]],
  ])
  assert.deepEqual(items.slice(1).map((it) => it.bucket), [null, null, null, null], "no seat, no bucket")
  assert.deepEqual(items.flatMap((it) => it.findings).sort(), blocked.map((b) => b.id).sort(), "nothing is dropped")
  assert.deepEqual(clusterBlocked([]), [])
  assert.deepEqual(clusterBlocked(undefined), [])
})

test("writer≡reader: the item key IS the stop rule's bucket, finding for finding", () => {
  const list: Blocked[] = [
    f("a-1", "src/doors/ship.ts", 75),
    f("a-2", "./src/engines/coworker-run.ts", 239),
    f("a-3", "src/engines/../doors/x.ts", 39),
    f("a-4", "bin/whitehartlane", 467),
    f("a-5", "templates/pr-review/hooks/intake.sh", 92),
    f("a-6"),
    f("a-7", "src/b.ts"),
    f("a-8", "src/b.ts", 0),
    f("a-9", "src/c.ts", "40" as unknown as number),
  ]
  const SCRIPTED = join(import.meta.dirname, "review-bench", "scripted")
  const canned = readdirSync(SCRIPTED).filter((n) => n.endsWith(".verdict.json")).map((n) => ({ id: n, blocked: (JSON.parse(readFileSync(join(SCRIPTED, n), "utf8")) as { blocked: Blocked[] }).blocked }))
  // one bucket, two implementations — on hand-written shapes AND on the old rail's real verdicts
  for (const b of [...list, ...canned.flatMap((c) => c.blocked)]) assert.equal(bucketOf(b), stopBucketOf(b), `${b.id}: the key from cluster.mjs must equal bucketOf`)
  for (const it of clusterBlocked(list)) for (const id of it.findings) if (it.bucket !== null) assert.equal(it.bucket, stopBucketOf(list.find((b) => b.id === id)!), `${id} sits in its own bucket's item`)
  // and one QUESTION, one ANSWER: a fully located verdict makes exactly as many items as the stop rule counts root-cause buckets
  for (const [n, want] of [["h1-ship-gate", 2], ["h2-prompted-stamp", 2], ["h3-review-gate", 4]] as const) {
    const { blocked } = canned.find((c) => c.id === `${n}.verdict.json`)!
    assert.equal(clusterBlocked(blocked).length, new Set(blocked.map(stopBucketOf)).size, `${n}: one item per bucket`)
    assert.equal(clusterBlocked(blocked).length, want)
  }
})

// ── the real hook ────────────────────────────────────────────────────
const TPL = join(import.meta.dirname, "..", "templates", "pr-review")
const hook = (name: string, cwd: string) => {
  const r = spawnSync("bash", [`hooks/${name}`], { cwd, encoding: "utf8" })
  return { code: r.status ?? 125, out: `${r.stdout}${r.stderr}` }
}
// the staged program's shape — the whole template, the way the door copies it (pr-review.test.ts's fixture)
function progFixture(setup: (dir: string) => void) {
  const tmp = mkdtempSync(join(tmpdir(), "aos-fix-plan-"))
  const dir = join(tmp, "prog")
  cpSync(TPL, dir, { recursive: true })
  mkdirSync(join(dir, "data", "review"), { recursive: true })
  setup(dir)
  return { dir, tmp }
}

test("divide.sh: the real hook writes a valid fix plan — every blocked id under exactly one item, mapped once, verdict.json untouched", () => {
  const blocked = [...nine, drain]
  const p = progFixture((dir) => {
    writeFileSync(join(dir, "data", "review", "verdict.json"), JSON.stringify({ verdict: "reject", blocked, advisory: [], adopt: [{ id: "principles-1", test_path: "test/review/principles-1.test.ts", kind: "repro" }] }, null, 2))
    for (const u of ["auth-fix", "auth-tests"]) mkdirSync(join(dir, "data", "trace", "units", u), { recursive: true })
  })
  const verdict = join(p.dir, "data", "review", "verdict.json")
  const planFile = join(p.dir, "data", "review", "fix-plan.json")
  const before = readFileSync(verdict, "utf8")
  const first = hook("divide.sh", p.dir)
  assert.equal(first.code, 0, first.out)
  assert.match(first.out, /broadcast 10 blocked finding\(s\) to 2 party file\(s\): auth-fix, auth-tests; fix plan: 2 item\(s\)/)

  const plan = JSON.parse(readFileSync(planFile, "utf8")) as Item[]
  // valid: the shape, the order, the nine fields — worst first even though it was filed last
  assert.deepEqual(seats(plan), [
    ["F1", "P0", "src/drain.ts", 45, ["questions-9"]],
    ["F2", "P0", "src/stop.ts", 4, nine.map((b) => b.id)],
  ])
  assert.deepEqual(plan.map((it) => it.bucket), ["drain.ts:1", "stop.ts:0"])
  for (const it of plan) {
    assert.deepEqual(Object.keys(it), KEYS)
    assert.deepEqual(it.claims, it.findings.map((id) => blocked.find((b) => b.id === id)!.claim))
    assert.equal(it.claims.length, it.findings.length)
  }
  // exactly one item per blocked finding, and no stranger in the plan
  const carried = plan.flatMap((it) => it.findings)
  assert.deepEqual([...carried].sort(), blocked.map((b) => b.id).sort())
  assert.equal(new Set(carried).size, carried.length)

  // MAP.md keeps every blocked id — mapped exactly once (the adopt handover may name it again)
  const map = readFileSync(join(p.dir, "feedback", "MAP.md"), "utf8")
  for (const b of blocked) assert.equal(map.split("\n").filter((l) => l.startsWith(`${b.id} -> `)).length, 1, `${b.id} is mapped once`)
  assert.equal(map.split("\n").filter((l) => /^\S+ -> auth-fix, auth-tests \(/.test(l)).length, blocked.length, "one mapping line per blocked finding — and no stranger")

  // every party file renders FROM the plan: one section per item, all merged findings inside
  for (const name of ["auth-fix", "auth-tests"]) {
    const text = readFileSync(join(p.dir, "feedback", `${name}.md`), "utf8")
    assert.match(text, /ONE FIX LIST: 2 item\(s\)/)
    assert.deepEqual(
      text.split("\n").filter((l) => l.startsWith("## F")),
      ["## F1 — P0 — src/drain.ts:45 — 1 finding(s): questions-9", `## F2 — P0 — src/stop.ts:4 — 9 finding(s): ${nine.map((b) => b.id).join(", ")}`],
    )
    assert.equal((text.match(/ONE root cause: fix it ONCE/g) ?? []).length, 1, "only the merged item says so")
    for (const b of blocked) assert.match(text, new RegExp(`^### ${b.id} — ${b.severity} \\(${b.lens}\\)$`, "m"), `${b.id} keeps its own block inside its item`)
    assert.match(text, /- \*\*fix guarantee\*\*: stop settles only once no worker is working \(principles-1\)/)
  }
  // verdict.json is NOT the plan's to change: the stop rule, the supervisor comment and the overrule door read it
  assert.equal(readFileSync(verdict, "utf8"), before)
  // deterministic: a re-run writes the same plan
  assert.equal(hook("divide.sh", p.dir).code, 0)
  assert.deepEqual(JSON.parse(readFileSync(planFile, "utf8")), plan)
  rmSync(p.tmp, { recursive: true, force: true })
})

test("divide.sh: no trace routes the list to author.md; an accept writes an empty plan and no feedback", () => {
  const noTrace = progFixture((dir) => writeFileSync(join(dir, "data", "review", "verdict.json"), JSON.stringify({ verdict: "reject", blocked: [drain], advisory: [], adopt: [] })))
  const r = hook("divide.sh", noTrace.dir)
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /party file\(s\): author; fix plan: 1 item\(s\)/)
  assert.deepEqual(readdirSync(join(noTrace.dir, "feedback")).sort(), ["MAP.md", "author.md"])
  rmSync(noTrace.tmp, { recursive: true, force: true })

  // a plan left behind by a rejected round never outlives the accept
  const accept = progFixture((dir) => {
    writeFileSync(join(dir, "data", "review", "verdict.json"), JSON.stringify({ verdict: "accept", blocked: [], advisory: [], adopt: [] }))
    writeFileSync(join(dir, "data", "review", "fix-plan.json"), JSON.stringify([{ item: "F1", findings: ["principles-1"] }]))
  })
  const a = hook("divide.sh", accept.dir)
  assert.equal(a.code, 0, a.out)
  assert.match(a.out, /accept — no feedback/)
  assert.equal(existsSync(join(accept.dir, "feedback")), false)
  assert.deepEqual(JSON.parse(readFileSync(join(accept.dir, "data", "review", "fix-plan.json"), "utf8")), [])
  rmSync(accept.tmp, { recursive: true, force: true })
})
