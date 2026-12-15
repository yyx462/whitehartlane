#!/usr/bin/env node
// test/review-bench/bench.ts — the review bench: scores the `whl review` rail
// (templates/pr-review) against a frozen pool of cases, so a change to the
// rail's MECHANISM is measured before it lands. README.md carries the protocol.
//
//   cases                        list the pool
//   check [--all]                pool self-consistency: every key proves what it claims
//   rehearse                     zero tokens: the REAL chain, scripted lens minds
//   live …                       REAL agents — opt-in; the one verb `npm test` never calls
//   score <run-dir> --case <id>  re-score one finished run dir
//   compare a.json b.json        the release gate
//   ref <old-run-dir> …          adopt a history case: pick its key, find its reference
//
// The bench never edits the rail. It reads the repo's own trace reader and TOML
// parser rather than re-spelling either (a hand-rolled reader is how the rail
// once lost a whole lens order — intake.sh's "one reader" receipt).
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, join, normalize, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parse as parseToml } from "smol-toml"
import { readTrace, sumUnitTokens } from "../../src/adapters/trace.ts"
import { clusterBlocked } from "../../templates/pr-review/hooks/lib/cluster.mjs"
import { CANNED, MINDS, type Spec } from "./scripted/index.ts"

const HERE = import.meta.dirname
const ROOT = join(HERE, "..", "..") // the checkout the bench lives in: the rail under test
const CASES_DIR = join(HERE, "cases")
const SCRIPTED = join(HERE, "scripted")
const WHL = join(ROOT, "bin", "whl")
const STUB = join(ROOT, "test", "orchestrator-stub.mjs")
const WINDOW = 40 // one file, one 40-line window — the stop rule's root-cause bucket (src/doors/stop-rule.ts)

// ── shell ───────────────────────────────────────────────────────────
type Run = { code: number; out: string; stdout: string; stderr: string; killed: boolean }
type RunOpts = { cwd?: string; env?: Record<string, string | undefined>; timeout?: number; log?: string }
// NODE_TEST_CONTEXT never rides down: under `npm test` it turns a child
// `node --test` into "run() called recursively" and the files are SKIPPED
const BASE_ENV: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "NODE_TEST_CONTEXT")) as Record<string, string>

export function run(cmd: string, args: string[], opts: RunOpts = {}): Run {
  const env: Record<string, string | undefined> = { ...BASE_ENV, ...opts.env }
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k]
  if (opts.log) {
    // no pipe may stay open under a levy: a detached runner holding it would
    // hang this call until the job ends — the output goes to a file instead
    const fd = openSync(opts.log, "w")
    try {
      const r = spawnSync(cmd, args, { cwd: opts.cwd, env, stdio: ["ignore", fd, fd], timeout: opts.timeout })
      const out = readFileSync(opts.log, "utf8")
      return { code: r.status ?? 125, out, stdout: out, stderr: "", killed: r.status === null }
    } finally {
      closeSync(fd)
    }
  }
  const r = spawnSync(cmd, args, { cwd: opts.cwd, env, encoding: "utf8", timeout: opts.timeout, maxBuffer: 256 * 1024 * 1024 })
  const stdout = r.stdout ?? ""
  const stderr = r.stderr ?? ""
  return { code: r.status ?? 125, out: `${stdout}${stderr}`, stdout, stderr, killed: r.status === null }
}

const gitRun = (args: string[], cwd?: string) => spawnSync("git", cwd ? ["-C", cwd, ...args] : args, { env: BASE_ENV })
export function git(cwd: string, ...args: string[]): string {
  const r = gitRun(args, cwd)
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} in ${cwd || "(cwd)"} → ${r.status}: ${String(r.stderr).trim().slice(0, 300)}`)
  return String(r.stdout).trim()
}
// bytes, untouched: a test file read off a commit must stay byte-identical to the one a lens froze
const gitBytes = (cwd: string, ...args: string[]): Buffer => {
  const r = gitRun(args, cwd)
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} in ${cwd} → ${r.status}: ${String(r.stderr).trim().slice(0, 300)}`)
  return r.stdout
}
const gitOk = (cwd: string, ...args: string[]): boolean => {
  try {
    git(cwd, ...args)
    return true
  } catch {
    return false
  }
}
const shaOf = (repo: string, ref: string): string | null => (gitOk(repo, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`) ? git(repo, "rev-parse", `${ref}^{commit}`) : null)
const lines = (file: string): string[] => (existsSync(file) ? readFileSync(file, "utf8").split("\n").map((s) => s.trim()).filter(Boolean) : [])
const json = (file: string): unknown => {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return null
  }
}

// temp dirs: mkdtemp under os.tmpdir(), removed on EVERY exit (a failed
// assertion leaves nothing behind either)
const tmpDirs = new Set<string>()
export function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  tmpDirs.add(d)
  return d
}
export function cleanupTmp(): void {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true })
  tmpDirs.clear()
}
process.on("exit", cleanupTmp)

// ── the case pool ───────────────────────────────────────────────────
export type Size = "small" | "medium" | "long"
export type Source = "seeded" | "history" | "control" | "loop"
export type Split = "dev" | "holdout"
export type Expect = "reject" | "accept" | "skip"
export type KeyDefect = { id: string; file: string; line: number; severity: string; claim: string; test: string; reference: "base" | "ref" }
// a loop = one PR reviewed at two heads in order (a real round 1, the fix, its real round 2); each round's keys are that round's own
export type Round = { n: number; head_sha: string; key: KeyDefect[] }
export type Case = {
  id: string
  title: string
  size: Size
  source: Source
  split: Split
  expect: Expect
  key: KeyDefect[] // every round's keys, flattened, for a loop
  dir: string
  build?: { builder: string; subdir: string; base: string; head: string }
  history?: { base_sha: string; head_sha: string; ref_sha: string }
  loop?: { base_sha: string; ref_sha: string; rounds: Round[] }
}

const oneOf = <T extends string>(v: unknown, allowed: readonly T[], what: string): T => {
  if (typeof v !== "string" || !allowed.includes(v as T)) throw new Error(`${what}: expected one of ${allowed.join("|")}, got ${JSON.stringify(v)}`)
  return v as T
}
const nonEmpty = (v: unknown, what: string): string => {
  if (typeof v !== "string" || !v.trim()) throw new Error(`${what}: expected a non-empty string, got ${JSON.stringify(v)}`)
  return v
}
const fullSha = (v: unknown, what: string): string => {
  const s = nonEmpty(v, what)
  if (!/^[0-9a-f]{40}$/.test(s)) throw new Error(`${what}: a full 40-hex sha, got ${s}`)
  return s
}

export function loadCases(dir = CASES_DIR): Case[] {
  const out: Case[] = []
  for (const ent of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!ent.isDirectory()) continue
    const caseDir = join(dir, ent.name)
    const file = join(caseDir, "case.toml")
    if (!existsSync(file)) throw new Error(`${relative(ROOT, file)}: a case dir with no case.toml`)
    const t = parseToml(readFileSync(file, "utf8")) as Record<string, unknown>
    const id = nonEmpty(t.id, `${ent.name}: id`)
    if (id !== ent.name) throw new Error(`${relative(ROOT, file)}: id ${JSON.stringify(id)} does not match its dir ${ent.name}`)
    const source = oneOf(t.source, ["seeded", "history", "control", "loop"], `${id}: source`)
    const keysOf = (raw: unknown, what: string): KeyDefect[] =>
      ((raw ?? []) as Record<string, unknown>[]).map((k) => ({
        id: nonEmpty(k.id, `${what}.id`),
        file: nonEmpty(k.file, `${what}.file`),
        line: Number(k.line),
        severity: oneOf(k.severity, ["P0", "P1"], `${what}.severity`),
        claim: nonEmpty(k.claim, `${what}.claim`),
        test: nonEmpty(k.test, `${what}.test`),
        reference: oneOf(k.reference, ["base", "ref"], `${what}.reference`),
      }))
    const kase: Case = {
      id,
      title: nonEmpty(t.title, `${id}: title`),
      size: oneOf(t.size, ["small", "medium", "long"], `${id}: size`),
      source,
      split: oneOf(t.split, ["dev", "holdout"], `${id}: split`),
      // a loop has no `expect`: each round expects reject unless its own key is empty
      expect: source === "loop" ? "reject" : oneOf(t.expect, ["reject", "accept", "skip"], `${id}: expect`),
      key: source === "loop" ? [] : keysOf(t.key, `${id}: key`),
      dir: caseDir,
    }
    if (source === "loop") {
      if (t.key !== undefined) throw new Error(`${id}: a loop's keys live under their [[round]] blocks, not in a top-level [[key]]`)
      const h = (t.history ?? {}) as Record<string, unknown>
      const rounds: Round[] = ((t.round ?? []) as Record<string, unknown>[]).map((r) => ({
        n: Number(r.n),
        head_sha: fullSha(r.head_sha, `${id}: round ${String(r.n)} head_sha`),
        key: keysOf(r.key, `${id}: round ${String(r.n)}: key`),
      }))
      // exactly two, in order — the shape the scorer reads (round2_*, r1_resolved)
      if (rounds.length !== 2 || rounds[0].n !== 1 || rounds[1].n !== 2) throw new Error(`${id}: a loop carries exactly two [[round]] blocks, n = 1 then n = 2 — got ${rounds.map((r) => `n = ${JSON.stringify(r.n)}`).join(", ") || "none"}`)
      const ids = rounds.flatMap((r) => r.key.map((k) => k.id))
      if (new Set(ids).size !== ids.length) throw new Error(`${id}: a key id appears in two rounds — one id, one defect`)
      kase.loop = { base_sha: fullSha(h.base_sha, `${id}: history.base_sha`), ref_sha: fullSha(h.ref_sha, `${id}: history.ref_sha`), rounds }
      kase.key = rounds.flatMap((r) => r.key)
      kase.expect = kase.key.length ? "reject" : "accept"
    } else if (source === "history") {
      const h = (t.history ?? {}) as Record<string, unknown>
      kase.history = { base_sha: fullSha(h.base_sha, `${id}: history.base_sha`), head_sha: fullSha(h.head_sha, `${id}: history.head_sha`), ref_sha: fullSha(h.ref_sha, `${id}: history.ref_sha`) }
    } else {
      const b = (t.build ?? {}) as Record<string, unknown>
      kase.build = { builder: nonEmpty(b.builder, `${id}: build.builder`), subdir: nonEmpty(b.subdir, `${id}: build.subdir`), base: nonEmpty(b.base, `${id}: build.base`), head: nonEmpty(b.head, `${id}: build.head`) }
    }
    if (source !== "seeded" && source !== "control" && !existsSync(join(caseDir, "pr.md"))) throw new Error(`${id}: a ${source} case carries pr.md — all the reviewer is told`)
    for (const k of kase.key) {
      if (!Number.isInteger(k.line) || k.line < 1) throw new Error(`${id}: key ${k.id}: line must be a positive integer, got ${JSON.stringify(k.line)}`)
      if (!existsSync(join(caseDir, k.test))) throw new Error(`${id}: key ${k.id}: test ${k.test} does not exist`)
    }
    out.push(kase)
  }
  return out
}

// A key is `key/<name>.ts` in the bench and becomes `test/review/<name>.test.ts`
// where it runs — the prove gate's own repro home, so its relative imports
// resolve exactly as a lens's repro would. Never `*.test.ts` in the bench: the
// lane's own glob (test/**/*.test.ts) would run every hidden key in this tree.
const stem = (testPath: string): string => basename(testPath).replace(/(\.test)?\.ts$/, "")
export const keyTestPath = (k: KeyDefect): string => `test/review/${stem(k.test)}.test.ts`
const keyOf = (kase: Case, defect: string): KeyDefect => {
  const k = kase.key.find((x) => x.id === defect)
  if (!k) throw new Error(`${kase.id}: no key defect ${JSON.stringify(defect)} (have: ${kase.key.map((x) => x.id).join(", ") || "none"})`)
  return k
}

// a loop's round is its own review pass: `<id>#r<n>`, scored on that round's keys alone
export const roundId = (kase: Case, n: number): string => `${kase.id}#r${n}`
export const expectOf = (key: KeyDefect[]): Expect => (key.length ? "reject" : "accept")
export function roundView(kase: Case, round: Round): Case {
  return { ...kase, id: roundId(kase, round.n), key: round.key, expect: expectOf(round.key) }
}
const isRound2 = (c: CaseScore): boolean => c.source === "loop" && c.id.endsWith("#r2")
// per loop, off its round rows: the loop ended at its first accept, so no row follows one
export function loopsOf(cases: CaseScore[]): LoopScore[] {
  const ids = [...new Set(cases.filter((c) => c.source === "loop").map((c) => c.id.split("#")[0]))]
  return ids.map((id) => {
    const rows = cases.filter((c) => c.id === id || c.id.startsWith(`${id}#`))
    const r2 = rows.find((c) => c.id.endsWith("#r2"))
    const accepted = rows.find((c) => c.verdict === "accept")
    return { id, rounds_run: rows.length, accepted_at_round: accepted ? (accepted.id.endsWith("#r2") ? 2 : 1) : null, round2_coverage: r2?.coverage ?? null, round2_wall_min: r2?.wall_min ?? null, r1_resolved: rows[0]?.r1_resolved ?? null }
  })
}

function walk(dir: string, out: string[] = [], base = dir): string[] {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name)
    if (ent.isDirectory()) walk(p, out, base)
    else if (ent.name !== ".DS_Store") out.push(relative(base, p)) // Finder droppings are not pool content
  }
  return out
}
// the pool's identity: two results with different hashes did not score the
// same cases — `compare` refuses them
export function poolHash(dir = CASES_DIR): string {
  const h = createHash("sha256")
  for (const rel of walk(dir).sort()) {
    h.update(rel)
    h.update("\0")
    h.update(readFileSync(join(dir, rel)))
    h.update("\0")
  }
  return h.digest("hex")
}

// ── the score (pure: a case + a verdict + timing) ───────────────────
export type Finding = { id?: string; severity?: string; outcome?: string; location?: { file?: string; line_start?: number } }
export type Verdict = { verdict?: string; blocked?: Finding[]; advisory?: Finding[] }
export type Timing = { wall_min: number | null; lens_min: Record<string, number | null>; tok_in: number | null; tok_out: number | null }
export type VerdictWord = "accept" | "reject" | "skip" | "none" | "refused"
export type CaseScore = {
  id: string
  size: Size
  source: Source
  split: Split
  expect: Expect
  verdict: VerdictWord
  verdict_ok: boolean
  key: number
  hits: number
  coverage: number | null
  blocked: number
  dups: number
  fix_items: number
  extra: number
  false_positives: number | null
  advisories: number
  wall_min: number | null
  lens_min: Record<string, number | null>
  tok_in: number | null
  tok_out: number | null
  under_10: boolean | null
  why?: string
  roster?: string[]
  jid?: string
  run_dir?: string
  r1_resolved?: boolean | null // loop rows only: round 1's key tests pass on round 2's head (read off the bytes, never off the manifest)
}
export type LoopScore = { id: string; rounds_run: number; accepted_at_round: number | null; round2_coverage: number | null; round2_wall_min: number | null; r1_resolved: boolean | null }
export type Aggregate = {
  coverage: number | null
  verdict_accuracy: number | null
  false_positives: number | null
  dup_ratio: number | null
  fix_items_total: number
  unkeyed: number
  advisory_mean: number | null
  wall_p50: number | null
  wall_p90: number | null
  wall_max: number | null
  under_10_share: number | null
  tok_in: number | null
  tok_out: number | null
  loop_round2_coverage: number | null
  loop_round2_wall_p50: number | null
  n: number
}
export type Result = { lane: string; split: string; pool_hash: string; model: string | null; whl_commit: string; whl_dirty: boolean; started_at: string; cases: CaseScore[]; aggregate: Aggregate; loops?: LoopScore[] } // `loops` is absent in a result written before loop cases

const NO_TIMING: Timing = { wall_min: null, lens_min: {}, tok_in: null, tok_out: null }

// prove.sh's normFile: path identity is normalized, never byte-exact
export const normalizeFile = (p: unknown): string => normalize(String(p ?? "").replace(/^\.\//, "")).replace(/^\.\/+/, "")
// a BLOCKED finding hits a key defect iff same file (full path, else basename)
// and within the 40-line window of the key's representative line
export function hitsKey(finding: Finding, k: KeyDefect): boolean {
  const f = normalizeFile(finding.location?.file)
  const kf = normalizeFile(k.file)
  const sameFile = f !== "" && (f === kf || basename(f) === basename(kf))
  const line = Number(finding.location?.line_start)
  return sameFile && Number.isFinite(line) && Math.abs(line - k.line) <= WINDOW
}

// …and it satisfies at most ONE key: the matching key with the smallest
// |line − key line| (a tie goes to the first key in order). Two defects 30
// lines apart are two root causes — one finding must not score both.
export function nearestKey(finding: Finding, keys: KeyDefect[]): number {
  let best = -1
  let dist = Number.POSITIVE_INFINITY
  keys.forEach((k, i) => {
    if (!hitsKey(finding, k)) return
    const d = Math.abs(Number(finding.location?.line_start) - k.line)
    if (d < dist) {
      best = i // strictly nearer: an equal distance keeps the earlier key
      dist = d
    }
  })
  return best
}

export function scoreCase(kase: Case, verdict: Verdict | null, timing: Timing = NO_TIMING, extra: { verdict?: VerdictWord; why?: string; roster?: string[]; jid?: string; run_dir?: string; fix_items?: number } = {}): CaseScore {
  const blocked = verdict?.blocked ?? []
  // the first finding assigned to a key hits it; every later one on that key is a dup
  const assigned = new Array<number>(kase.key.length).fill(0)
  let onKey = 0
  for (const f of blocked) {
    const i = nearestKey(f, kase.key)
    if (i < 0) continue
    assigned[i]++
    onKey++
  }
  const hits = assigned.filter((n) => n > 0).length
  const extraN = blocked.length - onKey
  const word: VerdictWord = extra.verdict ?? (verdict?.verdict === "accept" || verdict?.verdict === "reject" ? verdict.verdict : "none")
  return {
    id: kase.id,
    size: kase.size,
    source: kase.source,
    split: kase.split,
    expect: kase.expect,
    verdict: word,
    verdict_ok: word === kase.expect,
    key: kase.key.length,
    hits,
    coverage: kase.key.length ? hits / kase.key.length : null,
    blocked: blocked.length,
    dups: onKey - hits,
    // the fix list the fixer is handed: the plan the round wrote, else what the rail's own rule makes of the verdict
    fix_items: extra.fix_items ?? clusterBlocked(blocked).length,
    extra: extraN,
    false_positives: kase.source === "control" ? extraN : null,
    advisories: verdict?.advisory?.length ?? 0,
    wall_min: timing.wall_min,
    lens_min: timing.lens_min,
    tok_in: timing.tok_in,
    tok_out: timing.tok_out,
    under_10: timing.wall_min === null ? null : timing.wall_min < 10,
    ...(extra.why ? { why: extra.why } : {}),
    ...(extra.roster ? { roster: extra.roster } : {}),
    ...(extra.jid ? { jid: extra.jid } : {}),
    ...(extra.run_dir ? { run_dir: extra.run_dir } : {}),
  }
}

// nearest-rank percentiles (sort, take ceil(p·n)): honest on small lanes — no
// interpolated minute that no case ever took
const rank = (sorted: number[], p: number): number | null => (sorted.length ? sorted[Math.ceil((p / 100) * sorted.length) - 1] : null)
const sum = (xs: number[]): number => xs.reduce((a, x) => a + x, 0)
const known = (xs: (number | null | undefined)[]): number[] => xs.filter((x): x is number => x !== null && x !== undefined)

export function aggregateOf(cases: CaseScore[]): Aggregate {
  const keyed = cases.filter((c) => c.key > 0)
  const hits = sum(keyed.map((c) => c.hits))
  const key = sum(keyed.map((c) => c.key))
  const control = cases.filter((c) => c.source === "control")
  // noise is per REVIEW: a skip or a verdict-less round has no advisories to average in
  const reviewed = cases.filter((c) => c.verdict === "accept" || c.verdict === "reject")
  const walls = known(cases.map((c) => c.wall_min)).sort((a, b) => a - b)
  const dups = sum(cases.map((c) => c.dups))
  const tokIn = known(cases.map((c) => c.tok_in))
  const tokOut = known(cases.map((c) => c.tok_out))
  // the loop's own measure: round 2 alone — null when no loop reached round 2 (not measured, never a vacuous pass)
  const round2 = cases.filter(isRound2).filter((c) => c.key > 0)
  return {
    coverage: key ? hits / key : null,
    verdict_accuracy: cases.length ? cases.filter((c) => c.verdict_ok).length / cases.length : null,
    // a lane with no control case did not measure this — null, never a vacuous zero
    false_positives: control.length ? sum(control.map((c) => c.extra)) : null,
    dup_ratio: hits ? dups / hits : null,
    fix_items_total: sum(cases.map((c) => c.fix_items)),
    // a loop key is replayed history too: only what the old rail proved
    unkeyed: sum(cases.filter((c) => c.source === "history" || c.source === "loop").map((c) => c.extra)),
    advisory_mean: reviewed.length ? sum(reviewed.map((c) => c.advisories)) / reviewed.length : null,
    wall_p50: rank(walls, 50),
    wall_p90: rank(walls, 90),
    wall_max: walls.length ? walls[walls.length - 1] : null,
    under_10_share: walls.length ? cases.filter((c) => c.under_10 === true).length / walls.length : null,
    tok_in: tokIn.length ? sum(tokIn) : null,
    tok_out: tokOut.length ? sum(tokOut) : null,
    loop_round2_coverage: round2.length ? sum(round2.map((c) => c.hits)) / sum(round2.map((c) => c.key)) : null,
    loop_round2_wall_p50: rank(known(round2.map((c) => c.wall_min)).sort((a, b) => a - b), 50),
    n: cases.length,
  }
}

export function laneResult(o: { lane: string; split: string; model: string | null; cases: CaseScore[]; started_at?: string }): Result {
  return {
    lane: o.lane,
    split: o.split,
    pool_hash: poolHash(),
    model: o.model,
    whl_commit: git(ROOT, "rev-parse", "HEAD"),
    // the rail is under test in a worktree BEFORE it lands: a dirty rail is not the commit it sits on
    whl_dirty: git(ROOT, "status", "--porcelain", "--", "src", "templates", "bin", "skills", "package.json", "review-gate.toml") !== "",
    started_at: o.started_at ?? new Date().toISOString(),
    cases: o.cases,
    aggregate: aggregateOf(o.cases),
    loops: loopsOf(o.cases),
  }
}

// ── compare: the release gate ───────────────────────────────────────
export type Comparison = { exit: 0 | 1 | 2; verdict: "PASS" | "REGRESS" | "REFUSED"; lines: string[] }
// the gated columns. RISES are the ones where higher is better; false_positives
// must not rise. verdict_accuracy is gated because false_positives cannot see
// the opposite failure: a rail that leaves a clean PR `refused` or `none`
// blocks nothing (zero false positives) yet can no longer merge at all.
const GATED = ["coverage", "verdict_accuracy", "false_positives", "under_10_share", "loop_round2_coverage"] as const
const RISES = new Set<string>(["coverage", "verdict_accuracy", "under_10_share", "loop_round2_coverage"])
const PROSE: Record<(typeof GATED)[number], string> = { coverage: "coverage", verdict_accuracy: "verdict accuracy", false_positives: "false positives", under_10_share: "the under-10 share", loop_round2_coverage: "the loop's round-2 coverage" }
const PASS_LINE = `PASS — ${GATED.slice(0, -1).map((m) => PROSE[m]).join(", ")} and ${PROSE[GATED[GATED.length - 1]]} did not regress`

export function compareResults(a: Result, b: Result, opts: { release?: boolean } = {}): Comparison {
  const refuse = (why: string): Comparison => ({ exit: 2, verdict: "REFUSED", lines: [why] })
  // a result written before the loop cases carries no loop columns: that side reads n/a — never a vacuous pass
  const normalize = (r: Result): Result => (r.aggregate.loop_round2_coverage === undefined || r.aggregate.loop_round2_wall_p50 === undefined ? { ...r, aggregate: { ...r.aggregate, loop_round2_coverage: r.aggregate.loop_round2_coverage ?? null, loop_round2_wall_p50: r.aggregate.loop_round2_wall_p50 ?? null } } : r)
  a = normalize(a)
  b = normalize(b)
  if (a.pool_hash !== b.pool_hash) return refuse(`pool changed between the runs (a ${a.pool_hash.slice(0, 12)} ≠ b ${b.pool_hash.slice(0, 12)}) — the cases were edited; re-run the before lane on this pool`)
  if (a.split !== b.split) return refuse(`different splits (a ${a.split}, b ${b.split})`)
  const idsA = a.cases.map((c) => c.id).sort().join(",")
  const idsB = b.cases.map((c) => c.id).sort().join(",")
  if (idsA !== idsB) return refuse(`different case sets (a [${idsA}], b [${idsB}])`)
  if (opts.release && a.split !== "holdout") return refuse(`not a release gate: ${a.split} split`)

  const whole = new Set(["dups", "fix_items_total", "unkeyed", "tok_in", "tok_out"]) // counts print as counts — "2", never "2.000"
  const lines: string[] = []
  const fails: string[] = []
  const shown = (metric: string, n: number | null): string => (n === null ? "n/a" : whole.has(metric) ? String(n) : n.toFixed(3))
  const row = (metric: string, x: number | null, y: number | null, kind: "gate" | "watch" | "info") => {
    let gate = kind
    if (kind === "gate") {
      gate = "n/a"
      if (x !== null && y !== null) {
        const better = RISES.has(metric) ? y >= x : y <= x
        gate = !better ? "REGRESS" : y === x ? "PASS =" : `PASS ${y > x ? "+" : "−"}${Math.abs(y - x).toFixed(3)}`
        if (!better) fails.push(`${metric} ${shown(metric, x)} → ${shown(metric, y)}`)
      }
    }
    lines.push(`${metric.padEnd(20)}${shown(metric, x).padStart(11)}${shown(metric, y).padStart(11)}   ${gate}`)
  }
  lines.push(`${"metric".padEnd(20)}${`a · ${a.lane}`.padStart(11)}${`b · ${b.lane}`.padStart(11)}   gate`)
  for (const m of GATED) row(m, a.aggregate[m], b.aggregate[m], "gate")
  for (const m of ["dup_ratio", "advisory_mean", "tok_in", "tok_out", "wall_p90", "fix_items_total", "loop_round2_wall_p50"] as const) row(m, a.aggregate[m], b.aggregate[m], "watch")
  row("dups", sum(a.cases.map((c) => c.dups)), sum(b.cases.map((c) => c.dups)), "watch")
  for (const m of ["unkeyed", "wall_p50", "wall_max"] as const) row(m, a.aggregate[m], b.aggregate[m], "info")
  if (GATED.some((m) => a.aggregate[m] === null || b.aggregate[m] === null)) {
    lines.push("n/a on a gated column: that metric was not measured on one side — it does not block (a rehearsal carries no wall time; a lane where no loop reached round 2 carries no loop coverage)")
  }
  lines.push(fails.length ? `REGRESS — ${fails.join("; ")}` : PASS_LINE)
  if (a.split !== "holdout") lines.push("DEV SPLIT — a release needs the same result on holdout")
  return { exit: fails.length ? 1 : 0, verdict: fails.length ? "REGRESS" : "PASS", lines }
}

// ── materializing a case ────────────────────────────────────────────
type Ctx = { root: string; home: string; builds: number; roots: Map<string, string>; claimed: Set<string> } // one isolated store; one build root per builder run
const makeCtx = (root: string): Ctx => {
  const home = join(root, "home")
  mkdirSync(home, { recursive: true })
  return { root, home, builds: 0, roots: new Map(), claimed: new Set() }
}

// One builder run serves every case on a DIFFERENT subdir of it (fixtures.sh
// builds c1..c5 together). Two cases on the SAME repo — m2-freshness and its
// control twin m2-clean — each get a run of their own: an accept MOVES that
// repo's base branch, and the sibling's head would no longer be ahead of it.
function seededRepo(kase: Case, ctx: Ctx): string {
  const builder = resolve(kase.dir, kase.build!.builder)
  const claim = `${builder}\0${kase.build!.subdir}`
  let root = ctx.roots.get(builder)
  if (root === undefined || ctx.claimed.has(claim)) {
    root = join(ctx.root, `build-${ctx.builds++}`)
    mkdirSync(root, { recursive: true })
    const r = run("bash", [builder, root])
    if (r.code !== 0) throw new Error(`${basename(builder)} exited ${r.code}: ${r.stderr.trim().slice(-400)}`)
    ctx.roots.set(builder, root)
  }
  ctx.claimed.add(claim)
  const repo = join(root, kase.build!.subdir)
  if (!existsSync(join(repo, ".git"))) throw new Error(`${kase.id}: ${basename(builder)} built nothing at ${repo}`)
  return repo
}

// git refuses a ref-less bundle ("Refusing to create empty bundle") and a temp
// ref in the bench's own repo would show in every sibling worktree — so each
// bundle is cut from a throwaway --shared clone, the one place a private ref is free.
function cutBundle(source: string, sha: string, branch: string, file: string): void {
  const stage = join(tmp("whl-bench-stage-"), "stage")
  git("", "clone", "-q", "--shared", "--no-checkout", source, stage)
  git(stage, "update-ref", `refs/heads/${branch}`, sha)
  git(stage, "symbolic-ref", "HEAD", `refs/heads/${branch}`)
  git(stage, "bundle", "create", file, "HEAD", `refs/heads/${branch}`)
}
// a clone holding ONLY sha's ancestry — nothing later exists in it to fetch or show
function cloneAncestry(source: string, sha: string, branch: string, dest: string): string {
  const bundle = `${dest}.bundle`
  mkdirSync(dirname(dest), { recursive: true })
  cutBundle(source, sha, branch, bundle)
  git("", "clone", "-q", bundle, dest)
  rmSync(bundle, { force: true })
  git(dest, "remote", "remove", "origin") // the bundle was the whole world; there is nothing to fetch
  return dest
}
// the reviewers' repo for a history case: the head's ancestry on `pr`, the
// trunk it grew from on `master` — the two names `whl review` is handed
export function materializeHistory(kase: Case, dest: string, source = ROOT): { repo: string; base: string; head: string } {
  cloneAncestry(source, kase.history!.head_sha, "pr", dest)
  git(dest, "branch", "master", kase.history!.base_sha)
  return { repo: dest, base: "master", head: "pr" }
}

// a loop's reviewers' repo: round 1's ancestry on `r1`, the trunk on `master`. It GROWS one bundle per round (advanceLoop) — the fixer's push, replayed — so no round's reviewers can show a later round's bytes
export function materializeLoop(kase: Case, dest: string, source = ROOT): string {
  cloneAncestry(source, kase.loop!.rounds[0].head_sha, "r1", dest)
  git(dest, "branch", "master", kase.loop!.base_sha)
  return dest
}
export const roundOf = (kase: Case, n: number): Round => kase.loop!.rounds.find((r) => r.n === n)!
// put the case repo at round n's head: a named branch is the witness the merge arm needs on an accept
export function advanceLoop(kase: Case, repo: string, n: number, source = ROOT): void {
  const branch = `r${n}`
  if (shaOf(repo, branch) === null) {
    // the round's ancestry rides in on its own bundle: one fetch, and nothing is left to fetch from
    const bundle = `${repo}.r${n}.bundle`
    cutBundle(source, roundOf(kase, n).head_sha, branch, bundle)
    git(repo, "fetch", "-q", bundle, `refs/heads/${branch}:refs/heads/${branch}`)
    rmSync(bundle, { force: true })
  }
  git(repo, "checkout", "-q", branch)
}

// a detached checkout of one sha, the way prove.sh materializes a side —
// never the case repo's own working tree (a stray key file there is a leak
// every reviewer can read)
function detachedCheckout(repo: string, sha: string): string {
  const dir = join(tmp("whl-bench-co-"), "co")
  git(repo, "worktree", "add", "--detach", dir, sha)
  return dir
}

const depsLock = new Map<string, string>() // checkout → the lockfile it had when npm ci last ran
// prove.sh's own precondition: a checkout with a package.json gets its deps first
function ensureDeps(checkout: string): void {
  if (!existsSync(join(checkout, "package.json"))) return
  const lock = gitOk(checkout, "rev-parse", "HEAD:package-lock.json") ? git(checkout, "rev-parse", "HEAD:package-lock.json") : ""
  if (existsSync(join(checkout, "node_modules")) && depsLock.get(checkout) === lock) return
  const r = run("npm", ["ci", "--prefer-offline", "--no-audit", "--no-fund"], { cwd: checkout, timeout: 300_000 })
  if (r.code !== 0) throw new Error(`npm ci failed in ${checkout}: ${r.stderr.trim().slice(-300)}`)
  depsLock.set(checkout, lock)
}

export type Outcome = "pass" | "fail" | "load-error" | "runtime-error" | "killed"
// `npm test`'s lane guards, never a bare `node --test`: a history key is this
// repo's own test at an old commit, and bare it skips the teardown — one that
// drives a door could levy a REAL workflow or leave a detached watcher (the
// leaked-lens and 2026-11-04 receipts). The stub is the bench checkout's: the
// old heads predate the sweep file, and the contract is unchanged.
const LANE_FLAGS = ["--experimental-strip-types", "--import", join(ROOT, "test", "sweep-on-exit.mjs")]
const laneEnv = (): Record<string, string> => ({
  AGENTIC_OS_HOME: tmp("whl-bench-home-"), // an empty store: a key's outcome never depends on this machine's history
  AGENTIC_OS_NOTIFY: "0",
  AGENTIC_OS_ORCHESTRATOR: STUB, // a test that drives a door must never book a real workflow
  SHEP_SCOPE: "whl-test", // the lane's own scope label
  WHL_JEV_BIN: "/nonexistent-jev", // the gate's judge is a model call: down = the deterministic fail-safe full rail
})

// prove.sh's classification (runRepro): "fails" = nonzero WITH an AssertionError
// — a load error is not a fail, a crash is not a proven fact, a killed run is infra
function runTest(checkout: string, testPath: string, timeoutMs = 60_000): Outcome {
  const r = run("node", [...LANE_FLAGS, "--test", testPath], { cwd: checkout, env: laneEnv(), timeout: timeoutMs })
  if (r.killed) return "killed"
  if (r.code === 0) return "pass"
  if (/AssertionError/.test(r.out)) return "fail"
  if (!/^✔/m.test(r.out) && /ERR_MODULE_NOT_FOUND|Cannot find (module|package)|SyntaxError|ERR_UNSUPPORTED/.test(r.out)) return "load-error"
  return "runtime-error"
}
// drop a test where it expects to live, run it, remove it — prove.sh's own move
function testWith(checkout: string, testPath: string, bytes: Buffer): Outcome {
  const dest = join(checkout, testPath)
  mkdirSync(dirname(dest), { recursive: true })
  writeFileSync(dest, bytes)
  try {
    return runTest(checkout, testPath)
  } finally {
    rmSync(dest, { force: true })
  }
}
// a key test tracked in a case repo is a key the reviewers can read
function exposedKeys(repo: string, shas: string[], kase: Case): string[] {
  const blobs = new Map(kase.key.map((k) => [git(repo, "hash-object", join(kase.dir, k.test)), k.id]))
  const out: string[] = []
  for (const sha of shas) {
    for (const entry of git(repo, "ls-tree", "-r", sha, "--", "test/review").split("\n").filter(Boolean)) {
      const tab = entry.indexOf("\t")
      const id = blobs.get(entry.slice(0, tab).split(/\s+/)[2])
      if (id) out.push(`${id} is tracked at ${sha.slice(0, 8)}:${entry.slice(tab + 1)}`)
    }
  }
  return out
}

// ── check: the pool proves what it claims ───────────────────────────
type KeyRun = { k: KeyDefect; onHead: Outcome; onRef: Outcome }
type Carried = { k: KeyDefect; onHead: Outcome }
type CheckCase = { kase: Case; built: boolean; refs: string; hidden: boolean; keys: KeyRun[]; problems: string[]; round?: number; carry?: Carried[] }

function checkSeeded(kase: Case, ctx: Ctx): CheckCase {
  const row: CheckCase = { kase, built: false, refs: "?", hidden: true, keys: [], problems: [] }
  let repo: string
  try {
    repo = seededRepo(kase, ctx)
    row.built = true
  } catch (err) {
    row.problems.push(err instanceof Error ? err.message : String(err))
    return row
  }
  const base = shaOf(repo, kase.build!.base)
  const head = shaOf(repo, kase.build!.head)
  const wantsRef = kase.key.some((k) => k.reference === "ref")
  const ref = wantsRef ? shaOf(repo, "ref") : null
  const missing = [!base && kase.build!.base, !head && kase.build!.head, wantsRef && !ref && "ref"].filter(Boolean)
  row.refs = missing.length ? `MISSING ${missing.join(", ")}` : "ok"
  if (!base || !head) return row
  if (!gitOk(repo, "merge-base", "--is-ancestor", base, head)) row.problems.push(`${kase.id}: head is not ahead of base — the door refuses to review it`)
  const exposed = exposedKeys(repo, [base, head, ...(ref ? [ref] : [])], kase)
  row.hidden = exposed.length === 0
  for (const e of exposed) row.problems.push(`${kase.id}: key ${e} — the answer key is readable in the case repo`)
  for (const k of kase.key) {
    const refSha = k.reference === "ref" ? ref : base
    if (refSha) row.keys.push({ k, onHead: testWith(detachedCheckout(repo, head), keyTestPath(k), readFileSync(join(kase.dir, k.test))), onRef: testWith(detachedCheckout(repo, refSha), keyTestPath(k), readFileSync(join(kase.dir, k.test))) })
  }
  return row
}

function checkHistory(kase: Case, source = ROOT): CheckCase {
  const h = kase.history!
  const row: CheckCase = { kase, built: false, refs: "?", hidden: true, keys: [], problems: [] }
  const work = tmp("whl-bench-hist-")
  const head = materializeHistory(kase, join(work, "head"), source)
  row.built = shaOf(head.repo, h.head_sha) === h.head_sha
  const baseOk = shaOf(head.repo, h.base_sha) === h.base_sha && gitOk(head.repo, "merge-base", "--is-ancestor", h.base_sha, h.head_sha)
  // isolation by construction, proven: the reference (the fix) is not in the reviewers' world
  if (gitOk(head.repo, "cat-file", "-e", `${h.ref_sha}^{commit}`)) row.problems.push(`${kase.id}: ref ${h.ref_sha.slice(0, 10)} is reachable in the reviewers' clone — the bundle leaked a later commit`)
  const ref = cloneAncestry(source, h.ref_sha, "ref", join(work, "ref"))
  row.refs = baseOk && shaOf(ref, h.ref_sha) === h.ref_sha ? "ok" : "MISSING base or ref"
  // a reference that does not CONTAIN the head clears the keys by the change's absence, not by its fix
  if (!gitOk(ref, "cat-file", "-e", `${h.head_sha}^{commit}`)) row.problems.push(`${kase.id}: ref ${h.ref_sha.slice(0, 10)} does not contain the head — it cannot show the head's defects fixed`)
  const exposed = exposedKeys(head.repo, [h.head_sha], kase)
  row.hidden = exposed.length === 0
  for (const e of exposed) row.problems.push(`${kase.id}: key ${e} — the answer key is readable in the reviewers' repo`)
  const headCo = detachedCheckout(head.repo, h.head_sha)
  const refCo = detachedCheckout(ref, h.ref_sha)
  for (const co of [headCo, refCo]) ensureDeps(co) // this repo's tests import its own deps
  for (const k of kase.key) row.keys.push({ k, onHead: testWith(headCo, keyTestPath(k), readFileSync(join(kase.dir, k.test))), onRef: testWith(refCo, keyTestPath(k), readFileSync(join(kase.dir, k.test))) })
  return row
}

const keysOn = (co: string, kase: Case, keys: KeyDefect[]): Carried[] => keys.map((k) => ({ k, onHead: testWith(co, keyTestPath(k), readFileSync(join(kase.dir, k.test))) }))
// round 1's keys on round 2's head — `r1_resolved`, read off the bytes. `repo` is any repo holding round 2's commit
export function carryOf(kase: Case, repo = ROOT): Carried[] {
  const scan = scanner(repo)
  scan.visit(roundOf(kase, 2).head_sha)
  return keysOn(scan.dir, kase, roundOf(kase, 1).key)
}
// a key that still FAILS is a still-present defect; one that neither fails nor passes says nothing
export const resolvedOf = (carry: Carried[]): boolean | null => (carry.some((c) => c.onHead === "fail") ? false : carry.length && carry.every((c) => c.onHead === "pass") ? true : null)

// a loop proves what it claims ROUND BY ROUND, walking the repo `live` hands out: each round's world holds the heads up to its own and no later one
export function checkLoop(kase: Case, source = ROOT): CheckCase[] {
  const loop = kase.loop!
  const work = tmp("whl-bench-loop-")
  const repo = materializeLoop(kase, join(work, "repo"), source)
  const ref = cloneAncestry(source, loop.ref_sha, "ref", join(work, "ref"))
  const refCo = detachedCheckout(ref, loop.ref_sha)
  ensureDeps(refCo)
  return loop.rounds.map((round, i) => {
    advanceLoop(kase, repo, round.n, source)
    const row: CheckCase = { kase, built: false, refs: "?", hidden: true, keys: [], problems: [], round: round.n }
    row.built = shaOf(repo, `r${round.n}`) === round.head_sha
    // the door counts an earlier round as a prior of this one only when its head is on this head's history (verdictsForBranch's onBranch)
    if (!gitOk(repo, "merge-base", "--is-ancestor", loop.base_sha, round.head_sha)) row.problems.push(`${kase.id}: round ${round.n}'s head is not ahead of the base — the door refuses to review it`)
    const prior = loop.rounds[i - 1]
    if (prior && (prior.head_sha === round.head_sha || !gitOk(repo, "merge-base", "--is-ancestor", prior.head_sha, round.head_sha))) row.problems.push(`${kase.id}: round ${round.n}'s head does not descend from round ${prior.n}'s — the door would not count round ${prior.n} as a prior`)
    for (const later of loop.rounds.slice(i + 1)) {
      if (gitOk(repo, "cat-file", "-e", `${later.head_sha}^{commit}`)) row.problems.push(`${kase.id}: round ${later.n}'s commit is reachable in round ${round.n}'s repo — the fix leaked forward`)
    }
    if (gitOk(repo, "cat-file", "-e", `${loop.ref_sha}^{commit}`)) row.problems.push(`${kase.id}: ref ${loop.ref_sha.slice(0, 10)} is reachable in the reviewers' clone — the bundle leaked a later commit`)
    row.refs = row.built && shaOf(ref, loop.ref_sha) === loop.ref_sha && gitOk(ref, "cat-file", "-e", `${round.head_sha}^{commit}`) ? "ok" : "MISSING head or ref"
    // a key tracked at ANY ref this round's reviewers can show is readable
    const exposed = exposedKeys(repo, ["master", ...loop.rounds.slice(0, i + 1).map((r) => `r${r.n}`)], roundView(kase, round))
    row.hidden = exposed.length === 0
    for (const e of exposed) row.problems.push(`${kase.id}: round ${round.n} key ${e} — the answer key is readable in the reviewers' repo`)
    const co = detachedCheckout(repo, round.head_sha)
    ensureDeps(co)
    for (const k of round.key) row.keys.push({ k, onHead: testWith(co, keyTestPath(k), readFileSync(join(kase.dir, k.test))), onRef: testWith(refCo, keyTestPath(k), readFileSync(join(kase.dir, k.test))) })
    if (i === 0) return row
    row.carry = keysOn(co, kase, loop.rounds[0].key)
    for (const c of row.carry) {
      if (c.onHead === "fail" && !round.key.some((k) => k.test === c.k.test)) row.problems.push(`${kase.id}: round 1's key ${c.k.id} still FAILS on round ${round.n}'s head — a still-present defect must be a round-${round.n} key`)
      if (c.onHead !== "fail" && c.onHead !== "pass") row.problems.push(`${kase.id}: round 1's key ${c.k.id} is ${c.onHead} on round ${round.n}'s head — it neither clears nor stays, so the loop cannot say whether the fix resolved it`)
    }
    return row
  })
}

export function checkPool(opts: { all?: boolean; ids?: string[] } = {}): { rows: CheckCase[]; violations: string[]; keys: number } {
  const ctx = makeCtx(tmp("whl-bench-check-"))
  const rows = loadCases()
    .filter((kase) => !opts.ids || opts.ids.includes(kase.id))
    .filter((kase) => opts.all || (kase.source !== "history" && kase.source !== "loop"))
    .flatMap((kase) => {
      let checked: CheckCase[]
      try {
        checked = kase.source === "loop" ? checkLoop(kase) : [kase.source === "history" ? checkHistory(kase) : checkSeeded(kase, ctx)]
      } catch (err) {
        checked = [{ kase, built: false, refs: "?", hidden: false, keys: [], problems: [err instanceof Error ? err.message : String(err)] }]
      }
      for (const row of checked) {
        const who = row.round ? roundId(kase, row.round) : kase.id
        for (const { k, onHead, onRef } of row.keys) {
          if (onHead !== "fail") row.problems.push(`${who}: key ${k.id} is ${onHead} on head — a key that does not FAIL on an assertion proves nothing`)
          if (onRef !== "pass") row.problems.push(`${who}: key ${k.id} is ${onRef} on its reference (${k.reference}) — the key does not clear once the defect is fixed`)
        }
      }
      return checked
    })
  return { rows, violations: rows.flatMap((r) => r.problems), keys: rows.reduce((n, r) => n + r.keys.length, 0) }
}

function checkTable(res: ReturnType<typeof checkPool>): string {
  const head = ["case", "size", "source", "split", "expect", "build", "refs", "hidden", "key tests: head → reference"]
  const body = res.rows.map((r) => [
    r.round ? roundId(r.kase, r.round) : r.kase.id,
    r.kase.size,
    r.kase.source,
    r.kase.split,
    r.round ? expectOf(roundOf(r.kase, r.round).key) : r.kase.expect,
    r.built ? "ok" : "FAIL",
    r.refs,
    r.hidden ? "yes" : "NO",
    (r.keys.map(({ k, onHead, onRef }) => `${k.id} ${onHead} → ${onRef} (${k.reference})`).join("   ") || ((r.round ? roundOf(r.kase, r.round).key.length : r.kase.key.length) ? "not run" : "—")) +
      (r.carry?.length ? `   | round 1's keys on this head: ${r.carry.map(({ k, onHead }) => `${k.id} ${onHead}`).join(" ")}` : ""),
  ])
  return table(head, body)
}

// ── a finished run dir ──────────────────────────────────────────────
// the job's own trace: <sessions>/<sid>/jobs/<jid>/events.tsv (trace.ts's
// jobTracePath) — born → retired, per lens born → finished, unit.tokens
export function timingOf(runDir: string): Timing {
  const none: Timing = { wall_min: null, lens_min: {}, tok_in: null, tok_out: null }
  const trace = join(runDir, "..", "events.tsv")
  const { rows } = readTrace(trace)
  if (!rows.length) return none
  const born = rows.find((r) => r.kind === "job.born")?.ts_ms
  const retired = [...rows].reverse().find((r) => r.kind === "job.retired")?.ts_ms
  const lens_min: Record<string, number | null> = {}
  for (const lens of rosterOf(runDir)) {
    const b = rows.find((r) => r.kind === "pane.born" && r.stage === `w-${lens}`)?.ts_ms // first birth
    const fin = [...rows].reverse().find((r) => r.kind === "unit.finished" && r.stage === lens)?.ts_ms // last finish (a retry re-settles)
    lens_min[lens] = b !== undefined && fin !== undefined ? (fin - b) / 60_000 : null
  }
  const tok = sumUnitTokens(trace)
  return { wall_min: born !== undefined && retired !== undefined ? (retired - born) / 60_000 : null, lens_min, tok_in: tok?.input ?? null, tok_out: tok?.output ?? null }
}

// the lens roster: the door's handoff when the run carries one; an older run
// (before that handoff existed) is read the way the door derives it — smol-toml
// over the staged workflow.toml, never a text grep
function rosterOf(runDir: string): string[] {
  const handoff = lines(join(runDir, "data", "review", "lenses.txt"))
  if (handoff.length) return handoff
  const wf = join(runDir, "workflow.toml")
  if (!existsSync(wf)) return []
  const parsed = parseToml(readFileSync(wf, "utf8")) as { stage?: unknown }
  return (Array.isArray(parsed.stage) ? parsed.stage : [])
    .flatMap((s) => ((s as { units?: Array<{ id?: unknown }> })?.units ?? []).map((u) => u.id))
    .filter((x): x is string => typeof x === "string")
}

type RunState = { verdict: Verdict | null; outcome: string | null; roster: string[]; timing: Timing; fix_items: number | null }
// the round's own fix plan counts only when it carries this verdict's blocked findings exactly — a plan another round left behind is not this round's fix list
const planItems = (plan: unknown, blocked: Finding[] | undefined): number | null => {
  if (!Array.isArray(plan) || !blocked) return null
  const ids = (xs: unknown[]) => JSON.stringify(xs.map(String).sort())
  return ids(plan.flatMap((it) => (it as { findings?: unknown[] }).findings ?? [])) === ids(blocked.map((b) => b.id)) ? plan.length : null
}
export function readRunDir(runDir: string): RunState {
  const data = join(runDir, "data", "review")
  // merge.sh APPENDS one marker per run; the newest is the commission's end
  const merges = lines(join(data, "merge.json")).flatMap((l) => {
    try {
      return [JSON.parse(l) as { outcome?: string }]
    } catch {
      return []
    }
  })
  const verdict = json(join(data, "verdict.json")) as Verdict | null
  return {
    verdict,
    // the commission ends with the MERGE, not the verdict: a merge stage that
    // refused overrode what prove wrote (merge.sh's outcome marker)
    outcome: merges.length ? (merges[merges.length - 1].outcome ?? null) : null,
    roster: rosterOf(runDir),
    timing: timingOf(runDir),
    fix_items: planItems(json(join(data, "fix-plan.json")), verdict?.blocked),
  }
}
const asWord = (outcome: string | null | undefined): VerdictWord | undefined => (outcome === "accept" || outcome === "reject" || outcome === "refused" ? outcome : undefined)
// one finished run dir → one case score (rehearse, score and live all read a round this way)
export function scoreRunDir(kase: Case, runDir: string, extra: { jid?: string; why?: string } = {}): CaseScore {
  const state = readRunDir(runDir)
  return scoreCase(kase, state.verdict, state.timing, { verdict: asWord(state.outcome), roster: state.roster, jid: extra.jid, run_dir: runDir, why: extra.why, fix_items: state.fix_items ?? undefined })
}

// `whl jobs`, the way the drill reads it: the row whose first field is the
// job id, the state in the second, the run dir in the last
export function jobRow(jobsOut: string, jid: string): { state: string; dir: string } | null {
  for (const line of jobsOut.split("\n")) {
    const f = line.trim().split(/\s+/)
    if (jid && f[0] === jid) return { state: f[1] ?? "", dir: f[f.length - 1] ?? "" }
  }
  return null
}

// ── rehearse: the real chain, scripted minds ────────────────────────
const rehearsalEnv = (home: string): Record<string, string> => ({
  AGENTIC_OS_HOME: home, // an empty store: no verdict, ledger row or job lands in the real one
  AGENTIC_OS_NOTIFY: "0",
  AGENTIC_OS_ORCHESTRATOR: STUB, // a materialize-only drive must never book a real workflow (the leaked-lens receipt)
  WHL_GATE: "off", // the jev gate is a model call that ledgers into the store's review history
  WHL_JEV_BIN: "/nonexistent-jev", // and should that kill-switch ever be renamed: a gate that runs finds no judge and fails safe
})

// the door WITHOUT --from/--unattended only materializes and prints a receipt
// (a docs-only diff prints a skip receipt and materializes nothing)
function materialize(kase: Case, repo: string, prog: string, home: string): { skipped: boolean; receipt: string } {
  const r = run("bash", [WHL, "review", repo, "--base", kase.build!.base, "--head", kase.build!.head, "--out", prog, "--title", kase.title], { env: rehearsalEnv(home), timeout: 120_000 })
  const receipt = (r.stdout + r.stderr).trim().split("\n").filter((l) => /^(review|gate):/.test(l)).join(" · ")
  const skipped = /^review: skip — /m.test(r.stdout)
  if (r.code !== 0 && !skipped) throw new Error(`${kase.id}: the door exited ${r.code}: ${receipt || r.stderr.trim().slice(-300)}`)
  return { skipped, receipt }
}

function coverageMd(prog: string, lens: string, findings: Record<string, unknown>[], sites: string[]): string {
  const refs = [...sites, ...lines(join(prog, "data", "review", "files.txt")).map((f) => `${f}:1`)]
  for (const pad of ["INVARIANTS.md:1", "README.md:1", "data/REVIEWER.md:1"]) if (refs.length < 3) refs.push(pad)
  return [
    `# coverage — ${lens} (scripted rehearsal mind: zero tokens, canned)`,
    "",
    `Sites read: ${refs.join(" · ")}`,
    "",
    `Findings filed: ${findings.length}`,
    ...findings.map((f) => `- ${String(f.id)} [${String(f.severity)}] ${String(f.claim)}`),
    "",
    "Declined to judge: everything else — this mind proves the CHAIN (intake → prove → divide → merge), never a lens's judgment.",
    "",
  ].join("\n")
}

// a scripted mind writes exactly what a lens writes (SCHEMA.md): findings.jsonl
// + coverage.md, its repro tests under data/review/head/test/review/
function writeMind(prog: string, kase: Case, lens: string, specs: Spec[]): void {
  const unit = join(prog, "units", lens)
  mkdirSync(unit, { recursive: true })
  const findings: Record<string, unknown>[] = []
  const sites: string[] = []
  const reproOf = (testPath: string, expected: string) => ({ test_path: testPath, command: `node --test ${testPath}`, expected_failure: expected })
  const writeRepro = (testPath: string, bytes: Buffer | string) => {
    const dest = join(prog, "data", "review", "head", testPath)
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, bytes)
  }
  specs.forEach((s, i) => {
    const id = `${lens}-${i + 1}`
    const testPath = `test/review/${id}.test.ts`
    if (s.kind === "key") {
      const k = keyOf(kase, s.defect)
      const line = s.line ?? k.line
      writeRepro(testPath, readFileSync(join(kase.dir, k.test))) // the hidden test IS the repro, under the finding's own name
      findings.push({ id, lens, severity: s.severity, claim: k.claim, location: { file: k.file, line_start: line }, scenario: k.claim, repro: reproOf(testPath, k.claim), fix_guarantee: "scripted rehearsal finding: a sound fix keeps the key test green" })
      sites.push(`${k.file}:${line}`)
    } else if (s.kind === "refuted") {
      writeRepro(testPath, s.test)
      findings.push({ id, lens, severity: "P1", claim: s.claim, location: { file: s.file, line_start: s.line }, repro: reproOf(testPath, s.claim), fix_guarantee: "scripted rehearsal finding: a repro that PASSES on head is refuted by its own test" })
      sites.push(`${s.file}:${s.line}`)
    } else {
      findings.push({ id, lens, severity: s.severity ?? "P1", claim: s.claim, location: { file: s.file, line_start: s.line }, repro: reproOf(testPath, "(no repro was ever written)"), fix_guarantee: "scripted rehearsal finding: names a repro that does not exist" })
      sites.push(`${s.file}:${s.line}`)
    }
  })
  writeFileSync(join(unit, "findings.jsonl"), findings.map((f) => JSON.stringify(f) + "\n").join(""))
  writeFileSync(join(unit, "coverage.md"), coverageMd(prog, lens, findings, sites))
}

// the real hooks in the real materialized program, the way test/pr-review.test.ts
// drives them: intake → (per lens: mind, findings-check) → prove → divide → merge
function driveChain(kase: Case, prog: string): void {
  const hook = (name: string, env: Record<string, string> = {}) => run("bash", [`hooks/${name}`], { cwd: prog, env, timeout: 600_000 })
  const must = (r: Run, what: string) => {
    if (r.code !== 0) throw new Error(`${kase.id}: ${what} exited ${r.code}: ${r.out.trim().slice(-600)}`)
  }
  must(hook("intake.sh"), "intake.sh")
  for (const lens of lines(join(prog, "data", "review", "lenses.txt"))) {
    writeMind(prog, kase, lens, MINDS[kase.id]?.[lens] ?? [])
    must(hook("findings-check.sh", { WHL_UNIT: lens }), `findings-check.sh (${lens})`) // the lens stage's shape law, driven standalone
  }
  must(hook("prove.sh"), "prove.sh")
  must(hook("divide.sh"), "divide.sh")
  const merge = hook("merge.sh") // 0 = accepted and merged, 1 = rejected or refused — merge.json says which
  if (merge.code !== 0 && merge.code !== 1) throw new Error(`${kase.id}: merge.sh exited ${merge.code}: ${merge.out.trim().slice(-600)}`)
}

// peek: the test lane reads a program's own receipts (ledger.jsonl) before the
// temp root goes away — the rehearsal's artifacts exist only inside this call
export function rehearse(opts: { ids?: string[]; peek?: (kase: Case, prog: string) => void } = {}): Result {
  const ctx = makeCtx(tmp("whl-bench-rehearse-"))
  const scores: CaseScore[] = []
  for (const kase of loadCases().filter((kase) => !opts.ids || opts.ids.includes(kase.id))) {
    if (kase.source === "history") {
      // canned: the old rail's real verdict at that head — the rehearsal does not re-run it
      const canned = CANNED[kase.id]
      if (!canned || !existsSync(join(SCRIPTED, canned))) throw new Error(`${kase.id}: rehearse needs the old rail's verdict.json at scripted/${kase.id}.verdict.json`)
      scores.push(scoreCase(kase, json(join(SCRIPTED, canned)) as Verdict | null, NO_TIMING, { why: "canned: the old rail's real verdict" }))
      continue
    }
    if (kase.loop) {
      // canned the same way, once per round; `r1_resolved` is still read off the bytes — the probe `check` runs
      const rounds = kase.loop.rounds.map((round) => {
        const canned = CANNED[roundId(kase, round.n)]
        if (!canned || !existsSync(join(SCRIPTED, canned))) throw new Error(`${roundId(kase, round.n)}: rehearse needs the old rail's verdict.json for that round under scripted/`)
        return scoreCase(roundView(kase, round), json(join(SCRIPTED, canned)) as Verdict | null, NO_TIMING, { why: "canned: the old rail's real verdict" })
      })
      const r1_resolved = resolvedOf(carryOf(kase)) // the bench's own checkout holds every round's commit
      rounds.forEach((c) => (c.r1_resolved = r1_resolved))
      scores.push(...rounds)
      continue
    }
    const prog = join(ctx.root, `${kase.id}-prog`)
    const door = materialize(kase, seededRepo(kase, ctx), prog, ctx.home)
    if (door.skipped) {
      if (existsSync(prog)) throw new Error(`${kase.id}: the door printed a skip receipt but left ${prog} behind`)
      scores.push(scoreCase(kase, null, NO_TIMING, { verdict: "skip", why: door.receipt }))
      continue
    }
    driveChain(kase, prog)
    opts.peek?.(kase, prog)
    scores.push(scoreRunDir(kase, prog))
  }
  return laneResult({ lane: "rehearse", split: "all", model: "scripted (zero tokens)", cases: scores })
}

// ── live: REAL agents (opt-in) ──────────────────────────────────────
const LIVE_SAFETY = "live levies REAL pr-review jobs into the real store"
type LiveOpts = {
  lane: string
  out: string
  split?: "dev" | "holdout" | "all"
  ids?: string[]
  model?: string
  gate?: boolean
  scratch?: string
  pollSeconds?: number
  maxPolls?: number
  say?: (line: string) => void
}
const stamp = (d = new Date()): string => d.toISOString().slice(0, 16).split("-").join("").replace("T", "-").replace(":", "") // YYYYMMDD-HHMM

// pr.md of an old run = the door's own header (title, shas, file list) + the
// author's body. intake.sh rebuilds that header from the same shas, so only the
// body rides as --body-file — the reviewer reads exactly the old pr.md, once.
export function prBody(prMd: string): string | null {
  const all = prMd.split("\n")
  const at = all.findIndex((l) => l.startsWith("BASE ") && l.includes("  <-  HEAD "))
  let body = at < 0 ? all : all.slice(at + 1)
  while (body.length && body[0].trim() === "") body = body.slice(1) // the blank under the shas
  while (body.length && body[0].startsWith("- ")) body = body.slice(1) // the file list
  return body.join("\n").trim() || null
}

// the safety rail, on its own so the test lane can pin it WITHOUT ever calling
// live: the stub and an isolated home are the rehearsal's guards, and under
// live they would silently book nothing (or book into a sandbox) while real panes open
export function liveGuard(env: Record<string, string | undefined> = process.env): void {
  for (const v of ["AGENTIC_OS_ORCHESTRATOR", "AGENTIC_OS_HOME"]) {
    if (env[v]) throw new Error(`live: unset ${v} (${env[v]}) — ${LIVE_SAFETY} through the real orchestrator and store; the stub is the rehearsal's guard`)
  }
}

export function live(opts: LiveOpts): Result {
  liveGuard()
  const say = opts.say ?? ((line: string) => console.error(`live: ${line}`)) // a lane can run for hours: one line per case
  const scratch = opts.scratch ?? join(homedir(), ".scratch", "whl-review-bench", `live-${opts.lane.replace(/[^A-Za-z0-9._-]+/g, "-")}-${stamp()}`)
  const ctx = makeCtx(join(scratch, "build")) // NOT a tracked tmp: a live case repo outlives the levy that reads it
  const started_at = new Date().toISOString()
  let model: string | null = opts.model ?? null
  const cases: CaseScore[] = []
  const done = (c: CaseScore): void => {
    cases.push(c)
    say(`${c.id} → ${c.verdict}${c.jid ? ` (job ${c.jid})` : ""}`)
    // written after EVERY case: a lane that dies keeps what it scored
    mkdirSync(dirname(opts.out), { recursive: true })
    writeFileSync(opts.out, JSON.stringify(laneResult({ lane: opts.lane, split: opts.split ?? "all", model, cases, started_at }), null, 2) + "\n")
  }
  say(`${LIVE_SAFETY} — scratch under ${scratch}`)
  const pool = loadCases().filter((kase) => (!opts.ids || opts.ids.includes(kase.id)) && (!opts.split || opts.split === "all" || kase.split === opts.split))
  // one levy + poll + score — the same call for a single-pass case and for a loop round
  const levy = (kase: Case, repo: { repo: string; base: string; head: string }, tag: string, bodyFile: string | null): CaseScore => {
    const prog = join(scratch, `${tag}-prog`)
    // the old drill's proven call. WHL_GATE=off: the drill's receipts predate
    // the jev gate, which can SKIP a case and whose ledger learns from the real
    // store — a stochastic front door makes two lanes incomparable. --gate opts in.
    const r = run("bash", [WHL, "review", repo.repo, "--base", repo.base, "--head", repo.head, "--out", prog, "--title", kase.title, ...(bodyFile ? ["--body-file", bodyFile] : []), ...(opts.model ? ["--model", opts.model] : []), "--force", "--unattended"], { env: { WHL_GATE: opts.gate ? undefined : "off" }, log: `${prog}.log`, timeout: 600_000 })
    const jid = /^job: (\S+)$/m.exec(r.stdout)?.[1]
    model ??= /^model: (\S+)/m.exec(r.stdout)?.[1] ?? null // what the door actually pinned
    const receipt = r.stdout.trim().split("\n").filter((l) => /^(review|gate):/.test(l)).join(" · ")
    if (!jid) {
      // no job levied: a docs-only skip is the one legal reason
      const word: VerdictWord = /^(review|gate): skip — (docs-only|class docs_only)/m.test(r.stdout) ? "skip" : "none"
      return scoreCase(kase, null, NO_TIMING, { verdict: word, why: receipt || `the door exited ${r.code} with no job` })
    }
    say(`${kase.id}: levied job ${jid} — polling every ${opts.pollSeconds ?? 20} s`)
    const jobs = () => jobRow(run("bash", [WHL, "jobs"], { timeout: 120_000 }).stdout, jid)
    let row = jobs()
    for (let i = 0; row && row.state === "running" && i < (opts.maxPolls ?? 240); i++) {
      spawnSync("sleep", [String(opts.pollSeconds ?? 20)]) // 20 s × 240 = the 80-minute cap
      row = jobs()
    }
    if (!row || row.state === "running" || !existsSync(row.dir)) return scoreCase(kase, null, NO_TIMING, { verdict: "none", why: `job ${jid} never ended inside the cap (find it with: whl jobs)`, jid })
    return scoreRunDir(kase, row.dir, { jid })
  }
  for (const kase of pool) {
    const body = kase.source === "history" || kase.loop ? prBody(readFileSync(join(kase.dir, "pr.md"), "utf8")) : null
    const bodyFile = body ? join(scratch, `${kase.id}-body.md`) : null
    if (bodyFile) writeFileSync(bodyFile, body)
    if (kase.loop) {
      // ONE repo for both rounds: the door reads round 1's verdict as a prior of round 2's levy (same path, descending heads)
      const repo = materializeLoop(kase, join(scratch, kase.id))
      runLoop(kase, {
        advance: (n) => advanceLoop(kase, repo, n),
        // an unreadable fact is not a measured one: the loop still runs round 2, and says what it could not read
        resolve: () => {
          try {
            return resolvedOf(carryOf(kase, repo))
          } catch (err) {
            say(`${kase.id}: r1_resolved not read — ${err instanceof Error ? err.message : String(err)}`)
            return null
          }
        },
        levy: (round, branch) => levy(roundView(kase, round), { repo, base: "master", head: branch }, `${kase.id}-r${round.n}`, bodyFile),
        scored: done,
      })
      continue
    }
    const repo = kase.source === "history" ? materializeHistory(kase, join(scratch, kase.id)) : { repo: seededRepo(kase, ctx), base: kase.build!.base, head: kase.build!.head }
    done(levy(kase, repo, kase.id, bodyFile))
  }
  return laneResult({ lane: opts.lane, split: opts.split ?? "all", model, cases, started_at })
}

// a loop's order, with the levy injected so the test lane can drive it with no agent: the rounds run in sequence and the first accept ends it
export function runLoop(kase: Case, hooks: { advance: (n: number) => void; resolve: () => boolean | null; levy: (round: Round, branch: string) => CaseScore; scored?: (c: CaseScore) => void }): CaseScore[] {
  const rows: CaseScore[] = []
  for (const round of kase.loop!.rounds) {
    hooks.advance(round.n)
    let r1_resolved: boolean | null = null
    if (rows.length) r1_resolved = hooks.resolve() // the repo holds round 2's commit now: the fact is readable
    const c = hooks.levy(round, `r${round.n}`)
    rows.push(c)
    rows.forEach((row) => (row.r1_resolved = r1_resolved))
    hooks.scored?.(c)
    if (c.verdict === "accept") break
  }
  return rows
}

// ── ref: adopt a history case from an old run dir ───────────────────
export type RefAttempt = { origin: "frozen" | "maintained"; head: Outcome; trunk: Outcome | null; passAt: number | null }
export type RefCandidate = { finding: string; severity: string; outcome: string; test: string; attempts: RefAttempt[]; kept: RefAttempt | null }
export type RefCluster = { file: string; line: number; findings: Finding[]; candidates: RefCandidate[] }
export type RefSearch = { clusters: RefCluster[]; shas: string[]; ref: number | null; notDescendants: number; kept: { test: string; content: Buffer }[] }

// trunk merge commits after the head's date, oldest first, the tip last
function trunkCandidates(source: string, trunk: string, headSha: string): string[] {
  const since = git(source, "show", "-s", "--format=%cI", headSha)
  const tip = git(source, "rev-parse", trunk)
  const merges = git(source, "log", trunk, "--merges", `--since=${since}`, "--format=%H %ct")
    .split("\n")
    .filter(Boolean)
    .map((l) => ({ sha: l.split(" ")[0], at: Number(l.split(" ")[1]) }))
    .sort((a, b) => a.at - b.at)
    .map((m) => m.sha)
    .filter((sha) => sha !== tip)
  return [...merges, tip]
}

// the scan rides ONE shared clone: a checkout per commit, deps only when the lockfile moved
function scanner(source: string): { dir: string; visit: (sha: string) => void; at: (name: string, content: Buffer) => Outcome } {
  const dir = join(tmp("whl-bench-ref-"), "scan")
  git("", "clone", "-q", "--shared", "--no-checkout", source, dir)
  let seen: string | null = null
  return {
    dir,
    visit: (sha) => {
      if (seen === sha) return
      git(dir, "clean", "-fdq", "--", "test/review")
      git(dir, "checkout", "-q", "--detach", "--force", sha)
      ensureDeps(dir)
      seen = sha
    },
    at: (name, content) => testWith(dir, `test/review/${name}`, content),
  }
}

// One key per root-cause cluster (one file, one 40-line window): the first
// candidate that FAILS on the head, is GREEN on today's trunk, and passes on
// the earliest trunk merge CONTAINING the head. Bytes: the lens's frozen repro
// first; when drift has outdated that, the copy the trunk adopted and maintains
// (h1: all seven frozen repros of its largest cluster fail on today's trunk;
// five of their maintained copies are sound keys).
export function findRef(runDir: string, baseSha: string, headSha: string, opts: { source?: string; trunk?: string } = {}): RefSearch {
  const source = opts.source ?? ROOT
  const trunk = opts.trunk ?? "master"
  const data = join(runDir, "data", "review")
  const blocked = ((json(join(data, "verdict.json")) as Verdict | null)?.blocked ?? []) as (Finding & { repro?: { test_path?: string } })[]
  const order = new Map(blocked.map((f, i) => [f, i]))
  const lineOf = (f: Finding) => Number(f.location?.line_start ?? 0)
  // root-cause clusters: one file, one 40-line window, anchored on its smallest line
  const byFile = new Map<string, Finding[]>()
  for (const f of blocked) byFile.set(normalizeFile(f.location?.file), [...(byFile.get(normalizeFile(f.location?.file)) ?? []), f])
  const clusters: RefCluster[] = []
  for (const [file, fs] of byFile) {
    let cur: RefCluster | undefined
    for (const f of [...fs].sort((a, b) => lineOf(a) - lineOf(b))) {
      if (!cur || lineOf(f) - cur.line > WINDOW) {
        cur = { file, line: lineOf(f), findings: [], candidates: [] }
        clusters.push(cur)
      }
      cur.findings.push(f)
    }
  }
  clusters.sort((a, b) => Math.min(...a.findings.map((f) => order.get(f)!)) - Math.min(...b.findings.map((f) => order.get(f)!)))

  // only a trunk commit that CONTAINS the head can show the head's defects fixed:
  // an earlier merge passes the keys because the change is simply absent (h1's
  // PR reached the trunk by an override-merge two days after its head)
  const all = trunkCandidates(source, trunk, headSha)
  const shas = all.filter((sha) => gitOk(source, "merge-base", "--is-ancestor", headSha, sha))
  const tip = shas[shas.length - 1]
  const work = tmp("whl-bench-ref-")
  const headCo = detachedCheckout(cloneAncestry(source, headSha, "pr", join(work, "head")), headSha) // the reviewers' world
  ensureDeps(headCo)
  const { dir: scan, visit } = scanner(source)
  const tryAt = (co: string, name: string, content: Buffer): Outcome => testWith(co, `test/review/${name}`, content)
  const kept: { cand: RefCandidate; content: Buffer }[] = []
  for (const c of clusters) {
    // introduced before incomplete-fix (it passes on the pre-PR code: the
    // cleaner key), then the verdict's own order
    const sorted = [...c.findings].sort((x, y) => Number(y.outcome === "introduced") - Number(x.outcome === "introduced") || order.get(x)! - order.get(y)!)
    for (const f of sorted) {
      const testPath = String(f.repro?.test_path ?? "")
      const name = basename(testPath)
      const cand: RefCandidate = { finding: String(f.id), severity: String(f.severity ?? "P1"), outcome: String(f.outcome), test: `test/review/${stem(testPath)}.test.ts`, attempts: [], kept: null }
      c.candidates.push(cand)
      if (!name || !testPath.includes("/")) continue
      const sources: [RefAttempt["origin"], Buffer][] = []
      const frozen = join(data, "repros", testPath)
      if (existsSync(frozen)) sources.push(["frozen", readFileSync(frozen)]) // a run from before the teardown saved repros has none
      try {
        sources.push(["maintained", gitBytes(source, "show", `${trunk}:test/review/${name}`)])
      } catch {
        /* the trunk never adopted this one */
      }
      for (const [origin, content] of sources) {
        const a: RefAttempt = { origin, head: tryAt(headCo, name, content), trunk: null, passAt: null }
        cand.attempts.push(a)
        if (a.head !== "fail" || !tip) continue
        visit(tip)
        a.trunk = tryAt(scan, name, content)
        if (a.trunk !== "pass") continue // a key must be green on today's trunk: the living proof the defect is fixed and STAYS fixed
        for (let i = 0; i < shas.length; i++) {
          visit(shas[i])
          if (tryAt(scan, name, content) === "pass") {
            a.passAt = i
            break
          }
        }
        if (a.passAt !== null) {
          cand.kept = a
          kept.push({ cand, content })
          break
        }
      }
      if (cand.kept) break // ONE key test per cluster: the first that clears
    }
  }
  // the EARLIEST trunk candidate where EVERY kept test passes
  let ref: number | null = null
  for (let i = kept.length ? Math.max(...kept.map((k) => k.cand.kept!.passAt!)) : shas.length; i < shas.length; i++) {
    visit(shas[i])
    if (kept.every((k) => tryAt(scan, basename(k.cand.test), k.content) === "pass")) {
      ref = i
      break
    }
  }
  return { clusters, shas, ref, notDescendants: all.length - shas.length, kept: kept.map((k) => ({ test: basename(k.cand.test), content: k.content })) }
}

// a loop's reference: the earliest trunk merge CONTAINING the last round's head where EVERY round's kept tests pass. The run dirs are the rounds, oldest first; base and heads come off their own verdicts
export function findLoopRef(runDirs: string[], opts: { source?: string; trunk?: string } = {}): { rounds: RefSearch[]; base: string; heads: string[]; shas: string[]; ref: number | null } {
  const source = opts.source ?? ROOT
  const judged = (dir: string) => {
    const v = json(join(dir, "data", "review", "verdict.json")) as (Verdict & { base?: string; head?: string }) | null
    if (!v?.base || !v?.head) throw new Error(`${dir}: its verdict.json names no base and head — a loop is adopted off the rounds' own verdicts`)
    return { base: git(source, "rev-parse", `${v.base}^{commit}`), head: git(source, "rev-parse", `${v.head}^{commit}`) }
  }
  const facts = runDirs.map(judged)
  if (facts.some((f) => f.base !== facts[0].base)) throw new Error(`the rounds were judged against different bases — not one PR`)
  const base = facts[0].base
  for (let i = 1; i < facts.length; i++) {
    if (!gitOk(source, "merge-base", "--is-ancestor", facts[i - 1].head, facts[i].head)) throw new Error(`round ${i}'s head ${facts[i - 1].head.slice(0, 10)} is not an ancestor of round ${i + 1}'s ${facts[i].head.slice(0, 10)} — the door would not count it as a prior`)
  }
  const rounds = facts.map((f, i) => findRef(runDirs[i], base, f.head, opts)) // one search per round, each on its own head
  const last = rounds.length - 1
  const shas = rounds[last].shas // a trunk merge containing the LAST head contains every earlier round's
  const scan = scanner(source)
  let ref: number | null = null
  if (rounds.every((r) => r.ref !== null)) {
    // no candidate before a round's own earliest pass can satisfy that round
    const start = Math.max(...rounds.map((r, i) => (i === last ? r.ref! : Math.max(0, shas.indexOf(r.shas[r.ref!])))))
    for (let i = start; i < shas.length; i++) {
      scan.visit(shas[i])
      if (rounds.every((r) => r.kept.every((k) => scan.at(k.test, k.content) === "pass"))) {
        ref = i
        break
      }
    }
  }
  return { rounds, base, heads: facts.map((f) => f.head), shas, ref }
}

// ── output ──────────────────────────────────────────────────────────
function table(head: string[], rows: string[][]): string {
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)))
  const line = (cells: string[]) => cells.map((c, i) => (c ?? "").padEnd(w[i])).join("  ").trimEnd()
  return [line(head), ...rows.map(line)].join("\n")
}
const cell = (n: number | boolean | null | undefined, d = 3): string => (n === null || n === undefined ? "-" : typeof n === "boolean" ? (n ? "yes" : "no") : n.toFixed(d))

function formatScore(result: Result): string {
  const a = result.aggregate
  const head = ["case", "verdict", "ok", "key", "hits", "coverage", "blocked", "dups", "fix_items", "extra", "false_pos", "advisories", "wall_min", "lens_min"]
  const rows = result.cases.map((c) => [
    c.id,
    c.verdict,
    c.verdict_ok ? "yes" : "NO",
    String(c.key),
    String(c.hits),
    cell(c.coverage, 2),
    String(c.blocked),
    String(c.dups),
    String(c.fix_items),
    String(c.extra),
    cell(c.false_positives, 0),
    String(c.advisories),
    cell(c.wall_min, 1),
    Object.entries(c.lens_min).map(([l, m]) => `${l} ${cell(m, 1)}`).join(", "),
  ])
  const whys = result.cases.filter((c) => c.why).map((c) => `  ${c.id}: ${c.why}`)
  const loops = (result.loops ?? []).map((l) => `  ${l.id}: rounds_run ${l.rounds_run} · accepted_at_round ${cell(l.accepted_at_round, 0)} · round2_coverage ${cell(l.round2_coverage, 2)} · round2_wall_min ${cell(l.round2_wall_min, 1)} · r1_resolved ${cell(l.r1_resolved, 0)}`)
  return [
    table(head, rows),
    ...(loops.length ? ["", "loops:", ...loops] : []),
    ...(whys.length ? ["", "why:", ...whys] : []),
    "",
    `lane ${result.lane} · split ${result.split} · pool ${result.pool_hash.slice(0, 12)} · model ${result.model ?? "-"} · whl ${result.whl_commit.slice(0, 12)}${result.whl_dirty ? " (DIRTY — uncommitted rail changes)" : ""} · n ${a.n}`,
    `coverage ${cell(a.coverage)} · verdict_accuracy ${cell(a.verdict_accuracy)} · false_positives ${cell(a.false_positives, 0)} · dup_ratio ${cell(a.dup_ratio)} · fix_items_total ${a.fix_items_total} · unkeyed ${a.unkeyed} · advisory_mean ${cell(a.advisory_mean, 2)}`,
    `wall_min p50 ${cell(a.wall_p50, 1)} · p90 ${cell(a.wall_p90, 1)} · max ${cell(a.wall_max, 1)} · under_10_share ${cell(a.under_10_share, 2)} · tok_in ${cell(a.tok_in, 0)} · tok_out ${cell(a.tok_out, 0)}`,
    `loop round2 coverage ${cell(a.loop_round2_coverage)} · wall p50 ${cell(a.loop_round2_wall_p50, 1)}`,
    ...(a.wall_p50 === null ? ["(no wall time in this lane: scripted or canned verdicts are not the rail's speed)"] : []),
  ].join("\n")
}

// ── the CLI ─────────────────────────────────────────────────────────
const VALUE_FLAGS = new Set(["--split", "--cases", "--model", "--out", "--lane", "--case", "--base", "--head", "--scratch", "--round"])
function parseArgs(argv: string[]): { _: string[]; v: Record<string, string | true> } {
  const _: string[] = []
  const v: Record<string, string | true> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (VALUE_FLAGS.has(a)) v[a] = argv[++i] ?? ""
    else if (a.startsWith("--")) v[a] = true
    else _.push(a)
  }
  return { _, v }
}
const csv = (s: string | true | undefined): string[] | undefined => (typeof s === "string" ? s.split(",").map((x) => x.trim()).filter(Boolean) : undefined)

function main(argv: string[]): number {
  const { _, v } = parseArgs(argv)
  const verb = _[0]
  const need = (cond: unknown, usage: string): asserts cond => {
    if (!cond) {
      console.error(usage)
      process.exit(2)
    }
  }
  if (verb === "cases") {
    console.log(table(["case", "size", "source", "split", "expect", "key"], loadCases().map((k) => [k.id, k.size, k.source, k.split, k.loop ? k.loop.rounds.map((r) => `r${r.n} ${expectOf(r.key)}`).join(" ") : k.expect, String(k.key.length)])))
    console.log(`\npool ${poolHash().slice(0, 12)} (sha256 over cases/)`)
    return 0
  }
  if (verb === "check") {
    const res = checkPool({ all: v["--all"] === true, ids: csv(v["--cases"]) })
    console.log(checkTable(res))
    for (const p of res.violations) console.error(`  ✗ ${p}`)
    console.log(`\ncheck: ${new Set(res.rows.map((r) => r.kase.id)).size} cases · ${res.keys} key tests · ${res.violations.length} violation(s)${v["--all"] ? "" : " · seeded/control only (history and loop need --all: bundles + npm ci)"}`)
    return res.violations.length ? 1 : 0
  }
  if (verb === "rehearse") {
    const result = rehearse({ ids: csv(v["--cases"]) })
    console.log(formatScore(result))
    if (typeof v["--out"] === "string") writeFileSync(v["--out"], JSON.stringify(result, null, 2) + "\n")
    return 0
  }
  if (verb === "score") {
    const kase = loadCases().find((k) => k.id === v["--case"])
    need(_[1] && kase && (!kase.loop || v["--round"] === "1" || v["--round"] === "2"), "usage: bench score <run-dir> --case <id> [--round 1|2 — a loop case: one run dir is one round] [--out result.json]")
    const round = kase.loop ? roundView(kase, roundOf(kase, Number(v["--round"]))) : kase
    const result = laneResult({ lane: `score:${round.id}`, split: kase.split, model: null, cases: [scoreRunDir(round, _[1])] })
    console.log(formatScore(result))
    if (typeof v["--out"] === "string") writeFileSync(v["--out"], JSON.stringify(result, null, 2) + "\n")
    return 0
  }
  if (verb === "compare") {
    const read = (f: string | true | undefined): Result => {
      need(typeof f === "string", "usage: bench compare <a.json> <b.json> [--release]")
      return JSON.parse(readFileSync(f, "utf8")) as Result
    }
    const c = compareResults(read(_[1]), read(_[2]), { release: v["--release"] === true })
    for (const l of c.lines) console.log(l)
    return c.exit
  }
  if (verb === "ref") {
    const subject = (sha: string) => git(ROOT, "show", "-s", "--format=%cs %s", sha).slice(0, 76)
    const printSearch = (res: RefSearch): void => {
      for (const c of res.clusters) {
        console.log(`\n${c.file}:${c.line} — ${c.findings.length} blocked finding(s) in one ${WINDOW}-line window`)
        for (const x of c.candidates) {
          const attempts = x.attempts.map((a) => `${a.origin}: head ${a.head}${a.trunk ? `, trunk ${a.trunk}` : ""}`).join("  →  ")
          const cleared = x.kept?.passAt !== null && x.kept?.passAt !== undefined ? `  ⇒  passes at ${res.shas[x.kept.passAt].slice(0, 10)} (${subject(res.shas[x.kept.passAt])})` : ""
          console.log(`  ${x.kept ? "KEPT   " : "dropped"} ${x.finding.padEnd(16)} ${x.test}  ·  ${attempts || "no test to key on"}${cleared}`)
        }
      }
    }
    const keptOf = (res: RefSearch) => res.clusters.flatMap((c) => c.candidates.filter((x) => x.kept).map((x) => ({ ...x, file: c.file, line: c.line })))
    const keyToml = (header: string, x: { file: string; line: number; severity: string; test: string; kept: RefAttempt | null }, i: number): string =>
      `\n  ${header}\n  id = "d${i + 1}"\n  file = "${x.file}"\n  line = ${x.line}\n  severity = "${x.severity}"\n  test = "key/${stem(x.test)}.ts" # ${x.kept!.origin} copy of ${x.test}\n  reference = "ref"`
    if (_[2]) {
      // two run dirs = a loop: its rounds, oldest first
      const loop = findLoopRef([_[1], _[2]])
      loop.rounds.forEach((r, i) => {
        console.log(`\nround ${i + 1} — head ${loop.heads[i].slice(0, 10)}`)
        printSearch(r)
      })
      console.log(
        loop.ref === null
          ? `\nno trunk merge CONTAINING the last round's head where every round's kept tests pass`
          : `\nref_sha = ${loop.shas[loop.ref]} — the earliest trunk merge that CONTAINS the last round's head where EVERY round's kept tests pass: ${subject(loop.shas[loop.ref])}`,
      )
      if (loop.ref !== null) {
        console.log(`\n  [history]\n  base_sha = "${loop.base}"\n  ref_sha  = "${loop.shas[loop.ref]}"`)
        let i = 0
        loop.rounds.forEach((r, n) => {
          console.log(`\n  [[round]]\n  n = ${n + 1}\n  head_sha = "${loop.heads[n]}"`)
          keptOf(r).forEach((x) => console.log(keyToml("[[round.key]]", x, i++)))
        })
      }
      return loop.ref === null ? 1 : 0
    }
    need(_[1] && typeof v["--base"] === "string" && typeof v["--head"] === "string", "usage: bench ref <old-run-dir> --base <sha> --head <sha>   (adopt a history case: proposes its [history] + [[key]])   |   bench ref <round-1-run-dir> <round-2-run-dir>   (adopt a loop: proposes [history] + two [[round]])")
    const base = git(ROOT, "rev-parse", `${v["--base"]}^{commit}`)
    const head = git(ROOT, "rev-parse", `${v["--head"]}^{commit}`)
    const res = findRef(_[1], base, head)
    printSearch(res)
    const kept = keptOf(res)
    console.log(
      res.ref === null
        ? `\nno trunk merge CONTAINING the head where every kept test passes (${res.shas.length} candidate(s))`
        : `\nref_sha = ${res.shas[res.ref]} — the earliest trunk merge that CONTAINS the head (${res.ref + 1} of ${res.shas.length} candidates) where every kept test passes: ${subject(res.shas[res.ref])}`,
    )
    if (res.notDescendants) console.log(`(${res.notDescendants} earlier trunk merge(s) do not contain the head: a pass there is the change's absence, not its fix — skipped)`)
    if (kept.length) {
      console.log(`\n  [history]\n  base_sha = "${base}"\n  head_sha = "${head}"${res.ref === null ? "" : `\n  ref_sha  = "${res.shas[res.ref]}"`}`)
      kept.forEach((x, i) => console.log(keyToml("[[key]]", x, i)))
    }
    return res.ref === null ? 1 : 0
  }
  if (verb === "live") {
    need(typeof v["--lane"] === "string" && typeof v["--out"] === "string", "usage: bench live --lane <name> --out <file.json> [--split dev|holdout|all] [--cases a,b] [--model provider/model] [--gate]")
    console.error(`live: ${LIVE_SAFETY} — every non-skip case opens ≈3 lens sessions`)
    console.log(formatScore(live({ lane: v["--lane"], out: v["--out"], split: v["--split"] as LiveOpts["split"], ids: csv(v["--cases"]), model: typeof v["--model"] === "string" ? v["--model"] : undefined, gate: v["--gate"] === true })))
    return 0
  }
  console.error("usage: bench <cases | check [--all] | rehearse [--out f.json] | live --lane <n> --out <f.json> … | score <run-dir> --case <id> [--round 1|2] | compare <a.json> <b.json> [--release] | ref <old-run-dir> --base <sha> --head <sha> | ref <round-1-run-dir> <round-2-run-dir>>")
  return 2
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (err) {
    console.error(`bench: ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 2
  }
}
