#!/usr/bin/env node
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
const ROOT = join(HERE, "..", "..")
const CASES_DIR = join(HERE, "cases")
const SCRIPTED = join(HERE, "scripted")
const WHL = join(ROOT, "bin", "whl")
const STUB = join(ROOT, "test", "orchestrator-stub.mjs")
const WINDOW = 40

type Run = { code: number; out: string; stdout: string; stderr: string; killed: boolean }
type RunOpts = { cwd?: string; env?: Record<string, string | undefined>; timeout?: number; log?: string }
// NODE_TEST_CONTEXT must not ride down: under npm test it makes a child node --test skip its files — ADR 0018
const BASE_ENV: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "NODE_TEST_CONTEXT")) as Record<string, string>

export function run(cmd: string, args: string[], opts: RunOpts = {}): Run {
  const env: Record<string, string | undefined> = { ...BASE_ENV, ...opts.env }
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k]
  if (opts.log) {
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

export type Size = "small" | "medium" | "long"
export type Source = "seeded" | "history" | "control"
export type Split = "dev" | "holdout"
export type Expect = "reject" | "accept" | "skip"
export type KeyDefect = { id: string; file: string; line: number; severity: string; claim: string; test: string; reference: "base" | "ref" }
export type Case = {
  id: string
  title: string
  size: Size
  source: Source
  split: Split
  expect: Expect
  key: KeyDefect[]
  dir: string
  build?: { builder: string; subdir: string; base: string; head: string }
  history?: { base_sha: string; head_sha: string; ref_sha: string }
}

const oneOf = <T extends string>(v: unknown, allowed: readonly T[], what: string): T => {
  if (typeof v !== "string" || !allowed.includes(v as T)) throw new Error(`${what}: expected one of ${allowed.join("|")}, got ${JSON.stringify(v)}`)
  return v as T
}
const nonEmpty = (v: unknown, what: string): string => {
  if (typeof v !== "string" || !v.trim()) throw new Error(`${what}: expected a non-empty string, got ${JSON.stringify(v)}`)
  return v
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
    const source = oneOf(t.source, ["seeded", "history", "control"], `${id}: source`)
    const kase: Case = {
      id,
      title: nonEmpty(t.title, `${id}: title`),
      size: oneOf(t.size, ["small", "medium", "long"], `${id}: size`),
      source,
      split: oneOf(t.split, ["dev", "holdout"], `${id}: split`),
      expect: oneOf(t.expect, ["reject", "accept", "skip"], `${id}: expect`),
      key: ((t.key ?? []) as Record<string, unknown>[]).map((k) => ({
        id: nonEmpty(k.id, `${id}: key.id`),
        file: nonEmpty(k.file, `${id}: key.file`),
        line: Number(k.line),
        severity: oneOf(k.severity, ["P0", "P1"], `${id}: key.severity`),
        claim: nonEmpty(k.claim, `${id}: key.claim`),
        test: nonEmpty(k.test, `${id}: key.test`),
        reference: oneOf(k.reference, ["base", "ref"], `${id}: key.reference`),
      })),
      dir: caseDir,
    }
    for (const k of kase.key) {
      if (!Number.isInteger(k.line) || k.line < 1) throw new Error(`${id}: key ${k.id}: line must be a positive integer, got ${JSON.stringify((k as { line: number }).line)}`)
      if (!existsSync(join(caseDir, k.test))) throw new Error(`${id}: key ${k.id}: test ${k.test} does not exist`)
    }
    if (source === "history") {
      const h = (t.history ?? {}) as Record<string, unknown>
      const sha = (what: string): string => {
        const s = nonEmpty(h[what], `${id}: history.${what}`)
        if (!/^[0-9a-f]{40}$/.test(s)) throw new Error(`${id}: history.${what}: a full 40-hex sha, got ${s}`)
        return s
      }
      kase.history = { base_sha: sha("base_sha"), head_sha: sha("head_sha"), ref_sha: sha("ref_sha") }
      if (!existsSync(join(caseDir, "pr.md"))) throw new Error(`${id}: a history case carries pr.md — all the reviewer is told`)
    } else {
      const b = (t.build ?? {}) as Record<string, unknown>
      kase.build = { builder: nonEmpty(b.builder, `${id}: build.builder`), subdir: nonEmpty(b.subdir, `${id}: build.subdir`), base: nonEmpty(b.base, `${id}: build.base`), head: nonEmpty(b.head, `${id}: build.head`) }
    }
    out.push(kase)
  }
  return out
}

const stem = (testPath: string): string => basename(testPath).replace(/(\.test)?\.ts$/, "")
export const keyTestPath = (k: KeyDefect): string => `test/review/${stem(k.test)}.test.ts`
const keyOf = (kase: Case, defect: string): KeyDefect => {
  const k = kase.key.find((x) => x.id === defect)
  if (!k) throw new Error(`${kase.id}: no key defect ${JSON.stringify(defect)} (have: ${kase.key.map((x) => x.id).join(", ") || "none"})`)
  return k
}

function walk(dir: string, out: string[] = [], base = dir): string[] {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name)
    if (ent.isDirectory()) walk(p, out, base)
    else if (ent.name !== ".DS_Store") out.push(relative(base, p))
  }
  return out
}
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
}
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
  n: number
}
export type Result = { lane: string; split: string; pool_hash: string; model: string | null; whl_commit: string; whl_dirty: boolean; started_at: string; cases: CaseScore[]; aggregate: Aggregate }

const NO_TIMING: Timing = { wall_min: null, lens_min: {}, tok_in: null, tok_out: null }

export const normalizeFile = (p: unknown): string => normalize(String(p ?? "").replace(/^\.\//, "")).replace(/^\.\/+/, "")
// the matching rule, and the one-key-per-finding tie-break: ADR 0018
export function hitsKey(finding: Finding, k: KeyDefect): boolean {
  const f = normalizeFile(finding.location?.file)
  const kf = normalizeFile(k.file)
  const sameFile = f !== "" && (f === kf || basename(f) === basename(kf))
  const line = Number(finding.location?.line_start)
  return sameFile && Number.isFinite(line) && Math.abs(line - k.line) <= WINDOW
}

export function nearestKey(finding: Finding, keys: KeyDefect[]): number {
  let best = -1
  let dist = Number.POSITIVE_INFINITY
  keys.forEach((k, i) => {
    if (!hitsKey(finding, k)) return
    const d = Math.abs(Number(finding.location?.line_start) - k.line)
    if (d < dist) {
      best = i
      dist = d
    }
  })
  return best
}

export function scoreCase(kase: Case, verdict: Verdict | null, timing: Timing = NO_TIMING, extra: { verdict?: VerdictWord; why?: string; roster?: string[]; jid?: string; run_dir?: string; fix_items?: number } = {}): CaseScore {
  const blocked = verdict?.blocked ?? []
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

const rank = (sorted: number[], p: number): number | null => (sorted.length ? sorted[Math.ceil((p / 100) * sorted.length) - 1] : null)
const sum = (xs: number[]): number => xs.reduce((a, x) => a + x, 0)
const known = (xs: (number | null | undefined)[]): number[] => xs.filter((x): x is number => x !== null && x !== undefined)

export function aggregateOf(cases: CaseScore[]): Aggregate {
  const keyed = cases.filter((c) => c.key > 0)
  const hits = sum(keyed.map((c) => c.hits))
  const key = sum(keyed.map((c) => c.key))
  const control = cases.filter((c) => c.source === "control")
  const reviewed = cases.filter((c) => c.verdict === "accept" || c.verdict === "reject")
  const walls = known(cases.map((c) => c.wall_min)).sort((a, b) => a - b)
  const dups = sum(cases.map((c) => c.dups))
  const tokIn = known(cases.map((c) => c.tok_in))
  const tokOut = known(cases.map((c) => c.tok_out))
  return {
    coverage: key ? hits / key : null,
    verdict_accuracy: cases.length ? cases.filter((c) => c.verdict_ok).length / cases.length : null,
    false_positives: control.length ? sum(control.map((c) => c.extra)) : null,
    dup_ratio: hits ? dups / hits : null,
    fix_items_total: sum(cases.map((c) => c.fix_items)),
    unkeyed: sum(cases.filter((c) => c.source === "history").map((c) => c.extra)),
    advisory_mean: reviewed.length ? sum(reviewed.map((c) => c.advisories)) / reviewed.length : null,
    wall_p50: rank(walls, 50),
    wall_p90: rank(walls, 90),
    wall_max: walls.length ? walls[walls.length - 1] : null,
    under_10_share: walls.length ? cases.filter((c) => c.under_10 === true).length / walls.length : null,
    tok_in: tokIn.length ? sum(tokIn) : null,
    tok_out: tokOut.length ? sum(tokOut) : null,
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
    whl_dirty: git(ROOT, "status", "--porcelain", "--", "src", "templates", "bin", "skills", "package.json", "review-gate.toml") !== "",
    started_at: o.started_at ?? new Date().toISOString(),
    cases: o.cases,
    aggregate: aggregateOf(o.cases),
  }
}

export type Comparison = { exit: 0 | 1 | 2; verdict: "PASS" | "REGRESS" | "REFUSED"; lines: string[] }
// the gate columns, and why verdict accuracy is one of them: ADR 0018
const GATED = ["coverage", "verdict_accuracy", "false_positives", "under_10_share"] as const
const RISES = new Set<string>(["coverage", "verdict_accuracy", "under_10_share"])

export function compareResults(a: Result, b: Result, opts: { release?: boolean } = {}): Comparison {
  const refuse = (why: string): Comparison => ({ exit: 2, verdict: "REFUSED", lines: [why] })
  if (a.pool_hash !== b.pool_hash) return refuse(`pool changed between the runs (a ${a.pool_hash.slice(0, 12)} ≠ b ${b.pool_hash.slice(0, 12)}) — the cases were edited; re-run the before lane on this pool`)
  if (a.split !== b.split) return refuse(`different splits (a ${a.split}, b ${b.split})`)
  const idsA = a.cases.map((c) => c.id).sort().join(",")
  const idsB = b.cases.map((c) => c.id).sort().join(",")
  if (idsA !== idsB) return refuse(`different case sets (a [${idsA}], b [${idsB}])`)
  if (opts.release && a.split !== "holdout") return refuse(`not a release gate: ${a.split} split`)

  const whole = new Set(["dups", "fix_items_total", "unkeyed", "tok_in", "tok_out"])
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
    lines.push(`${metric.padEnd(17)}${shown(metric, x).padStart(11)}${shown(metric, y).padStart(11)}   ${gate}`)
  }
  lines.push(`${"metric".padEnd(17)}${`a · ${a.lane}`.padStart(11)}${`b · ${b.lane}`.padStart(11)}   gate`)
  for (const m of GATED) row(m, a.aggregate[m], b.aggregate[m], "gate")
  for (const m of ["dup_ratio", "advisory_mean", "tok_in", "tok_out", "wall_p90", "fix_items_total"] as const) row(m, a.aggregate[m], b.aggregate[m], "watch")
  row("dups", sum(a.cases.map((c) => c.dups)), sum(b.cases.map((c) => c.dups)), "watch")
  for (const m of ["unkeyed", "wall_p50", "wall_max"] as const) row(m, a.aggregate[m], b.aggregate[m], "info")
  if (GATED.some((m) => a.aggregate[m] === null || b.aggregate[m] === null)) {
    lines.push("n/a on a gated column: that metric was not measured on one side — it does not block (a rehearsal carries no wall time)")
  }
  lines.push(fails.length ? `REGRESS — ${fails.join("; ")}` : "PASS — coverage, verdict accuracy, false positives and the under-10 share did not regress")
  if (a.split !== "holdout") lines.push("DEV SPLIT — a release needs the same result on holdout")
  return { exit: fails.length ? 1 : 0, verdict: fails.length ? "REGRESS" : "PASS", lines }
}

type Ctx = { root: string; home: string; builds: number; roots: Map<string, string>; claimed: Set<string> }
const makeCtx = (root: string): Ctx => {
  const home = join(root, "home")
  mkdirSync(home, { recursive: true })
  return { root, home, builds: 0, roots: new Map(), claimed: new Set() }
}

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

// cut from a throwaway clone: a temp ref in this repo would show in every sibling worktree — ADR 0018
function cutBundle(source: string, sha: string, branch: string, file: string): void {
  const stage = join(tmp("whl-bench-stage-"), "stage")
  git("", "clone", "-q", "--shared", "--no-checkout", source, stage)
  git(stage, "update-ref", `refs/heads/${branch}`, sha)
  git(stage, "symbolic-ref", "HEAD", `refs/heads/${branch}`)
  git(stage, "bundle", "create", file, "HEAD", `refs/heads/${branch}`)
}
function cloneAncestry(source: string, sha: string, branch: string, dest: string): string {
  const bundle = `${dest}.bundle`
  mkdirSync(dirname(dest), { recursive: true })
  cutBundle(source, sha, branch, bundle)
  git("", "clone", "-q", bundle, dest)
  rmSync(bundle, { force: true })
  git(dest, "remote", "remove", "origin")
  return dest
}
export function materializeHistory(kase: Case, dest: string, source = ROOT): { repo: string; base: string; head: string } {
  cloneAncestry(source, kase.history!.head_sha, "pr", dest)
  git(dest, "branch", "master", kase.history!.base_sha)
  return { repo: dest, base: "master", head: "pr" }
}

function detachedCheckout(repo: string, sha: string): string {
  const dir = join(tmp("whl-bench-co-"), "co")
  git(repo, "worktree", "add", "--detach", dir, sha)
  return dir
}

const depsLock = new Map<string, string>()
function ensureDeps(checkout: string): void {
  if (!existsSync(join(checkout, "package.json"))) return
  const lock = gitOk(checkout, "rev-parse", "HEAD:package-lock.json") ? git(checkout, "rev-parse", "HEAD:package-lock.json") : ""
  if (existsSync(join(checkout, "node_modules")) && depsLock.get(checkout) === lock) return
  const r = run("npm", ["ci", "--prefer-offline", "--no-audit", "--no-fund"], { cwd: checkout, timeout: 300_000 })
  if (r.code !== 0) throw new Error(`npm ci failed in ${checkout}: ${r.stderr.trim().slice(-300)}`)
  depsLock.set(checkout, lock)
}

export type Outcome = "pass" | "fail" | "load-error" | "runtime-error" | "killed"
// npm test's lane guards, never a bare node --test: ADR 0018
const LANE_FLAGS = ["--experimental-strip-types", "--import", join(ROOT, "test", "sweep-on-exit.mjs")]
const laneEnv = (): Record<string, string> => ({
  AGENTIC_OS_HOME: tmp("whl-bench-home-"),
  AGENTIC_OS_NOTIFY: "0",
  AGENTIC_OS_ORCHESTRATOR: STUB,
  SHEP_SCOPE: "whl-test",
  WHL_JEV_BIN: "/nonexistent-jev",
})

function runTest(checkout: string, testPath: string, timeoutMs = 60_000): Outcome {
  const r = run("node", [...LANE_FLAGS, "--test", testPath], { cwd: checkout, env: laneEnv(), timeout: timeoutMs })
  if (r.killed) return "killed"
  if (r.code === 0) return "pass"
  if (/AssertionError/.test(r.out)) return "fail"
  if (!/^✔/m.test(r.out) && /ERR_MODULE_NOT_FOUND|Cannot find (module|package)|SyntaxError|ERR_UNSUPPORTED/.test(r.out)) return "load-error"
  return "runtime-error"
}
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

type KeyRun = { k: KeyDefect; onHead: Outcome; onRef: Outcome }
type CheckCase = { kase: Case; built: boolean; refs: string; hidden: boolean; keys: KeyRun[]; problems: string[] }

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
  if (gitOk(head.repo, "cat-file", "-e", `${h.ref_sha}^{commit}`)) row.problems.push(`${kase.id}: ref ${h.ref_sha.slice(0, 10)} is reachable in the reviewers' clone — the bundle leaked a later commit`)
  const ref = cloneAncestry(source, h.ref_sha, "ref", join(work, "ref"))
  row.refs = baseOk && shaOf(ref, h.ref_sha) === h.ref_sha ? "ok" : "MISSING base or ref"
  if (!gitOk(ref, "cat-file", "-e", `${h.head_sha}^{commit}`)) row.problems.push(`${kase.id}: ref ${h.ref_sha.slice(0, 10)} does not contain the head — it cannot show the head's defects fixed`)
  const exposed = exposedKeys(head.repo, [h.head_sha], kase)
  row.hidden = exposed.length === 0
  for (const e of exposed) row.problems.push(`${kase.id}: key ${e} — the answer key is readable in the reviewers' repo`)
  const headCo = detachedCheckout(head.repo, h.head_sha)
  const refCo = detachedCheckout(ref, h.ref_sha)
  for (const co of [headCo, refCo]) ensureDeps(co)
  for (const k of kase.key) row.keys.push({ k, onHead: testWith(headCo, keyTestPath(k), readFileSync(join(kase.dir, k.test))), onRef: testWith(refCo, keyTestPath(k), readFileSync(join(kase.dir, k.test))) })
  return row
}

export function checkPool(opts: { all?: boolean; ids?: string[] } = {}): { rows: CheckCase[]; violations: string[]; keys: number } {
  const ctx = makeCtx(tmp("whl-bench-check-"))
  const rows = loadCases()
    .filter((kase) => !opts.ids || opts.ids.includes(kase.id))
    .filter((kase) => opts.all || kase.source !== "history")
    .map((kase) => {
      let row: CheckCase
      try {
        row = kase.source === "history" ? checkHistory(kase) : checkSeeded(kase, ctx)
      } catch (err) {
        row = { kase, built: false, refs: "?", hidden: false, keys: [], problems: [err instanceof Error ? err.message : String(err)] }
      }
      for (const { k, onHead, onRef } of row.keys) {
        if (onHead !== "fail") row.problems.push(`${kase.id}: key ${k.id} is ${onHead} on head — a key that does not FAIL on an assertion proves nothing`)
        if (onRef !== "pass") row.problems.push(`${kase.id}: key ${k.id} is ${onRef} on its reference (${k.reference}) — the key does not clear once the defect is fixed`)
      }
      return row
    })
  return { rows, violations: rows.flatMap((r) => r.problems), keys: rows.reduce((n, r) => n + r.keys.length, 0) }
}

function checkTable(res: ReturnType<typeof checkPool>): string {
  const head = ["case", "size", "source", "split", "expect", "build", "refs", "hidden", "key tests: head → reference"]
  const body = res.rows.map((r) => [
    r.kase.id,
    r.kase.size,
    r.kase.source,
    r.kase.split,
    r.kase.expect,
    r.built ? "ok" : "FAIL",
    r.refs,
    r.hidden ? "yes" : "NO",
    r.keys.map(({ k, onHead, onRef }) => `${k.id} ${onHead} → ${onRef} (${k.reference})`).join("   ") || (r.kase.key.length ? "not run" : "—"),
  ])
  return table(head, body)
}

export function timingOf(runDir: string): Timing {
  const none: Timing = { wall_min: null, lens_min: {}, tok_in: null, tok_out: null }
  const trace = join(runDir, "..", "events.tsv")
  const { rows } = readTrace(trace)
  if (!rows.length) return none
  const born = rows.find((r) => r.kind === "job.born")?.ts_ms
  const retired = [...rows].reverse().find((r) => r.kind === "job.retired")?.ts_ms
  const lens_min: Record<string, number | null> = {}
  for (const lens of rosterOf(runDir)) {
    const b = rows.find((r) => r.kind === "pane.born" && r.stage === `w-${lens}`)?.ts_ms
    const fin = [...rows].reverse().find((r) => r.kind === "unit.finished" && r.stage === lens)?.ts_ms
    lens_min[lens] = b !== undefined && fin !== undefined ? (fin - b) / 60_000 : null
  }
  const tok = sumUnitTokens(trace)
  return { wall_min: born !== undefined && retired !== undefined ? (retired - born) / 60_000 : null, lens_min, tok_in: tok?.input ?? null, tok_out: tok?.output ?? null }
}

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
    outcome: merges.length ? (merges[merges.length - 1].outcome ?? null) : null,
    roster: rosterOf(runDir),
    timing: timingOf(runDir),
    fix_items: planItems(json(join(data, "fix-plan.json")), verdict?.blocked),
  }
}
const asWord = (outcome: string | null | undefined): VerdictWord | undefined => (outcome === "accept" || outcome === "reject" || outcome === "refused" ? outcome : undefined)
export function scoreRunDir(kase: Case, runDir: string, extra: { jid?: string; why?: string } = {}): CaseScore {
  const state = readRunDir(runDir)
  return scoreCase(kase, state.verdict, state.timing, { verdict: asWord(state.outcome), roster: state.roster, jid: extra.jid, run_dir: runDir, why: extra.why, fix_items: state.fix_items ?? undefined })
}

export function jobRow(jobsOut: string, jid: string): { state: string; dir: string } | null {
  for (const line of jobsOut.split("\n")) {
    const f = line.trim().split(/\s+/)
    if (jid && f[0] === jid) return { state: f[1] ?? "", dir: f[f.length - 1] ?? "" }
  }
  return null
}

const rehearsalEnv = (home: string): Record<string, string> => ({
  AGENTIC_OS_HOME: home,
  AGENTIC_OS_NOTIFY: "0",
  AGENTIC_OS_ORCHESTRATOR: STUB,
  WHL_GATE: "off",
  WHL_JEV_BIN: "/nonexistent-jev",
})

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
      writeRepro(testPath, readFileSync(join(kase.dir, k.test)))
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

function driveChain(kase: Case, prog: string): void {
  const hook = (name: string, env: Record<string, string> = {}) => run("bash", [`hooks/${name}`], { cwd: prog, env, timeout: 600_000 })
  const must = (r: Run, what: string) => {
    if (r.code !== 0) throw new Error(`${kase.id}: ${what} exited ${r.code}: ${r.out.trim().slice(-600)}`)
  }
  must(hook("intake.sh"), "intake.sh")
  for (const lens of lines(join(prog, "data", "review", "lenses.txt"))) {
    writeMind(prog, kase, lens, MINDS[kase.id]?.[lens] ?? [])
    must(hook("findings-check.sh", { WHL_UNIT: lens }), `findings-check.sh (${lens})`)
  }
  must(hook("prove.sh"), "prove.sh")
  must(hook("divide.sh"), "divide.sh")
  const merge = hook("merge.sh")
  if (merge.code !== 0 && merge.code !== 1) throw new Error(`${kase.id}: merge.sh exited ${merge.code}: ${merge.out.trim().slice(-600)}`)
}

export function rehearse(opts: { ids?: string[]; peek?: (kase: Case, prog: string) => void } = {}): Result {
  const ctx = makeCtx(tmp("whl-bench-rehearse-"))
  const scores: CaseScore[] = []
  for (const kase of loadCases().filter((kase) => !opts.ids || opts.ids.includes(kase.id))) {
    if (kase.source === "history") {
      const canned = CANNED[kase.id]
      if (!canned || !existsSync(join(SCRIPTED, canned))) throw new Error(`${kase.id}: rehearse needs the old rail's verdict.json at scripted/${kase.id}.verdict.json`)
      scores.push(scoreCase(kase, json(join(SCRIPTED, canned)) as Verdict | null, NO_TIMING, { why: "canned: the old rail's real verdict" }))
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
const stamp = (d = new Date()): string => d.toISOString().slice(0, 16).split("-").join("").replace("T", "-").replace(":", "")

export function prBody(prMd: string): string | null {
  const all = prMd.split("\n")
  const at = all.findIndex((l) => l.startsWith("BASE ") && l.includes("  <-  HEAD "))
  let body = at < 0 ? all : all.slice(at + 1)
  while (body.length && body[0].trim() === "") body = body.slice(1)
  while (body.length && body[0].startsWith("- ")) body = body.slice(1)
  return body.join("\n").trim() || null
}

export function liveGuard(env: Record<string, string | undefined> = process.env): void {
  for (const v of ["AGENTIC_OS_ORCHESTRATOR", "AGENTIC_OS_HOME"]) {
    if (env[v]) throw new Error(`live: unset ${v} (${env[v]}) — ${LIVE_SAFETY} through the real orchestrator and store; the stub is the rehearsal's guard`)
  }
}

export function live(opts: LiveOpts): Result {
  liveGuard()
  const say = opts.say ?? ((line: string) => console.error(`live: ${line}`))
  const scratch = opts.scratch ?? join(homedir(), ".scratch", "whl-review-bench", `live-${opts.lane.replace(/[^A-Za-z0-9._-]+/g, "-")}-${stamp()}`)
  const ctx = makeCtx(join(scratch, "build"))
  const started_at = new Date().toISOString()
  let model: string | null = opts.model ?? null
  const cases: CaseScore[] = []
  const done = (c: CaseScore): void => {
    cases.push(c)
    say(`${c.id} → ${c.verdict}${c.jid ? ` (job ${c.jid})` : ""}`)
    mkdirSync(dirname(opts.out), { recursive: true })
    writeFileSync(opts.out, JSON.stringify(laneResult({ lane: opts.lane, split: opts.split ?? "all", model, cases, started_at }), null, 2) + "\n")
  }
  say(`${LIVE_SAFETY} — scratch under ${scratch}`)
  const pool = loadCases().filter((kase) => (!opts.ids || opts.ids.includes(kase.id)) && (!opts.split || opts.split === "all" || kase.split === opts.split))
  for (const kase of pool) {
    const repo = kase.source === "history" ? materializeHistory(kase, join(scratch, kase.id)) : { repo: seededRepo(kase, ctx), base: kase.build!.base, head: kase.build!.head }
    const prog = join(scratch, `${kase.id}-prog`)
    const body = kase.source === "history" ? prBody(readFileSync(join(kase.dir, "pr.md"), "utf8")) : null
    if (body) writeFileSync(join(scratch, `${kase.id}-body.md`), body)
    const r = run("bash", [WHL, "review", repo.repo, "--base", repo.base, "--head", repo.head, "--out", prog, "--title", kase.title, ...(body ? ["--body-file", join(scratch, `${kase.id}-body.md`)] : []), ...(opts.model ? ["--model", opts.model] : []), "--force", "--unattended"], { env: { WHL_GATE: opts.gate ? undefined : "off" }, log: `${prog}.log`, timeout: 600_000 })
    const jid = /^job: (\S+)$/m.exec(r.stdout)?.[1]
    model ??= /^model: (\S+)/m.exec(r.stdout)?.[1] ?? null
    const receipt = r.stdout.trim().split("\n").filter((l) => /^(review|gate):/.test(l)).join(" · ")
    if (!jid) {
      const word: VerdictWord = /^(review|gate): skip — (docs-only|class docs_only)/m.test(r.stdout) ? "skip" : "none"
      done(scoreCase(kase, null, NO_TIMING, { verdict: word, why: receipt || `the door exited ${r.code} with no job` }))
      continue
    }
    say(`${kase.id}: levied job ${jid} — polling every ${opts.pollSeconds ?? 20} s`)
    const jobs = () => jobRow(run("bash", [WHL, "jobs"], { timeout: 120_000 }).stdout, jid)
    let row = jobs()
    for (let i = 0; row && row.state === "running" && i < (opts.maxPolls ?? 240); i++) {
      spawnSync("sleep", [String(opts.pollSeconds ?? 20)])
      row = jobs()
    }
    if (!row || row.state === "running" || !existsSync(row.dir)) {
      done(scoreCase(kase, null, NO_TIMING, { verdict: "none", why: `job ${jid} never ended inside the cap (find it with: whl jobs)`, jid }))
      continue
    }
    done(scoreRunDir(kase, row.dir, { jid }))
  }
  return laneResult({ lane: opts.lane, split: opts.split ?? "all", model, cases, started_at })
}

export type RefAttempt = { origin: "frozen" | "maintained"; head: Outcome; trunk: Outcome | null; passAt: number | null }
export type RefCandidate = { finding: string; severity: string; outcome: string; test: string; attempts: RefAttempt[]; kept: RefAttempt | null }
export type RefCluster = { file: string; line: number; findings: Finding[]; candidates: RefCandidate[] }
export type RefSearch = { clusters: RefCluster[]; shas: string[]; ref: number | null; notDescendants: number }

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

export function findRef(runDir: string, baseSha: string, headSha: string, opts: { source?: string; trunk?: string } = {}): RefSearch {
  const source = opts.source ?? ROOT
  const trunk = opts.trunk ?? "master"
  const data = join(runDir, "data", "review")
  const blocked = ((json(join(data, "verdict.json")) as Verdict | null)?.blocked ?? []) as (Finding & { repro?: { test_path?: string } })[]
  const order = new Map(blocked.map((f, i) => [f, i]))
  const lineOf = (f: Finding) => Number(f.location?.line_start ?? 0)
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

  const all = trunkCandidates(source, trunk, headSha)
  const shas = all.filter((sha) => gitOk(source, "merge-base", "--is-ancestor", headSha, sha))
  const tip = shas[shas.length - 1]
  const work = tmp("whl-bench-ref-")
  const headCo = detachedCheckout(cloneAncestry(source, headSha, "pr", join(work, "head")), headSha)
  ensureDeps(headCo)
  const scan = join(work, "scan")
  git("", "clone", "-q", "--shared", "--no-checkout", source, scan)
  let seen: string | null = null
  const visit = (sha: string) => {
    if (seen === sha) return
    git(scan, "clean", "-fdq", "--", "test/review")
    git(scan, "checkout", "-q", "--detach", "--force", sha)
    ensureDeps(scan)
    seen = sha
  }
  const tryAt = (co: string, name: string, content: Buffer): Outcome => testWith(co, `test/review/${name}`, content)
  const kept: { cand: RefCandidate; content: Buffer }[] = []
  for (const c of clusters) {
    const sorted = [...c.findings].sort((x, y) => Number(y.outcome === "introduced") - Number(x.outcome === "introduced") || order.get(x)! - order.get(y)!)
    for (const f of sorted) {
      const testPath = String(f.repro?.test_path ?? "")
      const name = basename(testPath)
      const cand: RefCandidate = { finding: String(f.id), severity: String(f.severity ?? "P1"), outcome: String(f.outcome), test: `test/review/${stem(testPath)}.test.ts`, attempts: [], kept: null }
      c.candidates.push(cand)
      if (!name || !testPath.includes("/")) continue
      const sources: [RefAttempt["origin"], Buffer][] = []
      const frozen = join(data, "repros", testPath)
      if (existsSync(frozen)) sources.push(["frozen", readFileSync(frozen)])
      try {
        sources.push(["maintained", gitBytes(source, "show", `${trunk}:test/review/${name}`)])
      } catch {
      }
      for (const [origin, content] of sources) {
        const a: RefAttempt = { origin, head: tryAt(headCo, name, content), trunk: null, passAt: null }
        cand.attempts.push(a)
        if (a.head !== "fail" || !tip) continue
        visit(tip)
        a.trunk = tryAt(scan, name, content)
        if (a.trunk !== "pass") continue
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
      if (cand.kept) break
    }
  }
  let ref: number | null = null
  for (let i = kept.length ? Math.max(...kept.map((k) => k.cand.kept!.passAt!)) : shas.length; i < shas.length; i++) {
    visit(shas[i])
    if (kept.every((k) => tryAt(scan, basename(k.cand.test), k.content) === "pass")) {
      ref = i
      break
    }
  }
  return { clusters, shas, ref, notDescendants: all.length - shas.length }
}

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
  return [
    table(head, rows),
    ...(whys.length ? ["", "why:", ...whys] : []),
    "",
    `lane ${result.lane} · split ${result.split} · pool ${result.pool_hash.slice(0, 12)} · model ${result.model ?? "-"} · whl ${result.whl_commit.slice(0, 12)}${result.whl_dirty ? " (DIRTY — uncommitted rail changes)" : ""} · n ${a.n}`,
    `coverage ${cell(a.coverage)} · verdict_accuracy ${cell(a.verdict_accuracy)} · false_positives ${cell(a.false_positives, 0)} · dup_ratio ${cell(a.dup_ratio)} · fix_items_total ${a.fix_items_total} · unkeyed ${a.unkeyed} · advisory_mean ${cell(a.advisory_mean, 2)}`,
    `wall_min p50 ${cell(a.wall_p50, 1)} · p90 ${cell(a.wall_p90, 1)} · max ${cell(a.wall_max, 1)} · under_10_share ${cell(a.under_10_share, 2)} · tok_in ${cell(a.tok_in, 0)} · tok_out ${cell(a.tok_out, 0)}`,
    ...(a.wall_p50 === null ? ["(no wall time in this lane: scripted or canned verdicts are not the rail's speed)"] : []),
  ].join("\n")
}

const VALUE_FLAGS = new Set(["--split", "--cases", "--model", "--out", "--lane", "--case", "--base", "--head", "--scratch"])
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
    console.log(table(["case", "size", "source", "split", "expect", "key"], loadCases().map((k) => [k.id, k.size, k.source, k.split, k.expect, String(k.key.length)])))
    console.log(`\npool ${poolHash().slice(0, 12)} (sha256 over cases/)`)
    return 0
  }
  if (verb === "check") {
    const res = checkPool({ all: v["--all"] === true, ids: csv(v["--cases"]) })
    console.log(checkTable(res))
    for (const p of res.violations) console.error(`  ✗ ${p}`)
    console.log(`\ncheck: ${res.rows.length} cases · ${res.keys} key tests · ${res.violations.length} violation(s)${v["--all"] ? "" : " · seeded/control only (history needs --all: bundles + npm ci)"}`)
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
    need(_[1] && kase, "usage: bench score <run-dir> --case <id> [--out result.json]")
    const result = laneResult({ lane: `score:${kase.id}`, split: kase.split, model: null, cases: [scoreRunDir(kase, _[1])] })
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
    need(_[1] && typeof v["--base"] === "string" && typeof v["--head"] === "string", "usage: bench ref <old-run-dir> --base <sha> --head <sha>   (adopt a history case: proposes its [history] + [[key]])")
    const base = git(ROOT, "rev-parse", `${v["--base"]}^{commit}`)
    const head = git(ROOT, "rev-parse", `${v["--head"]}^{commit}`)
    const res = findRef(_[1], base, head)
    const subject = (sha: string) => git(ROOT, "show", "-s", "--format=%cs %s", sha).slice(0, 76)
    for (const c of res.clusters) {
      console.log(`\n${c.file}:${c.line} — ${c.findings.length} blocked finding(s) in one ${WINDOW}-line window`)
      for (const x of c.candidates) {
        const attempts = x.attempts.map((a) => `${a.origin}: head ${a.head}${a.trunk ? `, trunk ${a.trunk}` : ""}`).join("  →  ")
        const cleared = x.kept?.passAt !== null && x.kept?.passAt !== undefined ? `  ⇒  passes at ${res.shas[x.kept.passAt].slice(0, 10)} (${subject(res.shas[x.kept.passAt])})` : ""
        console.log(`  ${x.kept ? "KEPT   " : "dropped"} ${x.finding.padEnd(16)} ${x.test}  ·  ${attempts || "no test to key on"}${cleared}`)
      }
    }
    const kept = res.clusters.flatMap((c) => c.candidates.filter((x) => x.kept).map((x) => ({ ...x, file: c.file, line: c.line })))
    console.log(
      res.ref === null
        ? `\nno trunk merge CONTAINING the head where every kept test passes (${res.shas.length} candidate(s))`
        : `\nref_sha = ${res.shas[res.ref]} — the earliest trunk merge that CONTAINS the head (${res.ref + 1} of ${res.shas.length} candidates) where every kept test passes: ${subject(res.shas[res.ref])}`,
    )
    if (res.notDescendants) console.log(`(${res.notDescendants} earlier trunk merge(s) do not contain the head: a pass there is the change's absence, not its fix — skipped)`)
    if (kept.length) {
      console.log(`\n  [history]\n  base_sha = "${base}"\n  head_sha = "${head}"${res.ref === null ? "" : `\n  ref_sha  = "${res.shas[res.ref]}"`}`)
      kept.forEach((x, i) => console.log(`\n  [[key]]\n  id = "d${i + 1}"\n  file = "${x.file}"\n  line = ${x.line}\n  severity = "${x.severity}"\n  test = "key/${stem(x.test)}.ts" # ${x.kept.origin} copy of ${x.test}\n  reference = "ref"`))
    }
    return res.ref === null ? 1 : 0
  }
  if (verb === "live") {
    need(typeof v["--lane"] === "string" && typeof v["--out"] === "string", "usage: bench live --lane <name> --out <file.json> [--split dev|holdout|all] [--cases a,b] [--model provider/model] [--gate]")
    console.error(`live: ${LIVE_SAFETY} — every non-skip case opens ≈3 lens sessions`)
    console.log(formatScore(live({ lane: v["--lane"], out: v["--out"], split: v["--split"] as LiveOpts["split"], ids: csv(v["--cases"]), model: typeof v["--model"] === "string" ? v["--model"] : undefined, gate: v["--gate"] === true })))
    return 0
  }
  console.error("usage: bench <cases | check [--all] | rehearse [--out f.json] | live --lane <n> --out <f.json> … | score <run-dir> --case <id> | compare <a.json> <b.json> [--release] | ref <old-run-dir> --base <sha> --head <sha>>")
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
