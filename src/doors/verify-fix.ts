// src/doors/verify-fix.ts — the ship door's exit when no next round can
// judge a fix (the loop is capped): the fix is verified MECHANICALLY.
// Every blocked finding's own repro — the review's kept bytes, never
// the author's — is re-run on a detached checkout of the newer head.
// All pass → the door merges under its own drift guards; anything
// else refuses. The fix commits get no lens review; the receipt says so.
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve, sep } from "node:path"
import type { Verdict } from "./ship.ts"

type Hit = { verdict: Verdict; path: string }

export type FixTarget = { ok: true; verdict: Verdict; path: string } | { ok: false; code: number; why: string }

// the verdict a verify answers to: the one that judged the most of this
// head — the NEAREST judged head on the lineage (rows at one head: the
// newest wins, the list's own order). By time alone, two levies judging
// one branch out of order name the older head.
export function fixTarget(repo: string, headSha: string, lineage: Hit[]): FixTarget {
  const behind = new Map<string, number>()
  const distance = (sha: string): number => {
    if (!sha) return Number.MAX_SAFE_INTEGER
    if (!behind.has(sha)) {
      try {
        behind.set(sha, Number(execFileSync("git", ["-C", repo, "rev-list", "--count", `${sha}..${headSha}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })))
      } catch {
        behind.set(sha, Number.MAX_SAFE_INTEGER)
      }
    }
    return behind.get(sha)!
  }
  let nearest: Hit | undefined
  for (const h of lineage) {
    if (!nearest || distance(h.verdict.head ?? "") < distance(nearest.verdict.head ?? "")) nearest = h
  }
  if (!nearest) {
    return { ok: false, code: 2, why: `no review verdict exists for head ${headSha.slice(0, 12)} or its lineage — nothing to verify; levy a review first` }
  }
  const judged = nearest.verdict.head ?? ""
  const at = judged.slice(0, 12)
  if (nearest.verdict.verdict !== "reject") {
    return { ok: false, code: 2, why: `the latest verdict on this lineage is '${nearest.verdict.verdict}' at ${at} — nothing to verify; an accept is the ordinary path (levy a review)` }
  }
  if (judged === headSha) {
    return { ok: false, code: 2, why: `the last verdict judged this exact head (${at}) — nothing newer to verify; the overrule door is the tool for a judged head: whl ship <repo> --pr <n> --overrule <file.json>` }
  }
  if (nearest.verdict.blocked.length === 0) {
    return { ok: false, code: 2, why: `the reject at ${at} lists no blocked finding — nothing to verify` }
  }
  return { ok: true, verdict: nearest.verdict, path: nearest.path }
}

// prove.sh's own classes, in its own order (hooks/prove.sh, runRepro)
export type ReproState = "pass" | "fail-assert" | "load-error" | "runtime-error" | "killed" | "flaky"
export type ReproRun = { code: number | null; signal: string | null; capped: boolean; out: string }

export function outcomeOf(r: ReproRun): ReproState {
  if (r.capped || r.signal != null || r.code == null || r.code === 124) return "killed"
  if (r.code === 0) return "pass"
  if (/AssertionError/.test(r.out)) return "fail-assert"
  if (!/^✔/m.test(r.out) && /ERR_MODULE_NOT_FOUND|Cannot find (module|package)|SyntaxError|ERR_UNSUPPORTED/.test(r.out)) return "load-error"
  return "runtime-error"
}

// "passes" is a claim about every run, not the first (prove.sh: a
// pass-then-fail repro is flaky, not refuted)
const settled = (a: ReproState, b: ReproState): ReproState =>
  a === "killed" || b === "killed" ? "killed"
  : a === "runtime-error" || b === "runtime-error" ? "runtime-error"
  : a === "pass" && b === "pass" ? "pass"
  : a !== b ? "flaky"
  : a

const STILL: Record<ReproState, string> = {
  pass: "passes",
  "fail-assert": "still fails on an assertion",
  "load-error": "cannot load",
  "runtime-error": "crashes on a non-assertion error",
  killed: "was killed (timeout/signal)",
  flaky: "is flaky (runs disagree)",
}

// prove.sh's spell: `timeout N` when the machine has one, the JS cap always
function runCapped(timeoutBin: boolean, seconds: number, bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): ReproRun {
  try {
    const out = execFileSync(timeoutBin ? "timeout" : bin, [...(timeoutBin ? [String(seconds)] : []), bin, ...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: seconds * 1000,
      encoding: "utf8",
    })
    return { code: 0, signal: null, capped: false, out }
  } catch (err) {
    const e = err as { status?: number | null; signal?: string | null; code?: string; stdout?: string; stderr?: string }
    return { code: e.status ?? null, signal: e.signal ?? null, capped: e.code === "ETIMEDOUT", out: `${e.stderr ?? ""}${e.stdout ?? ""}` }
  }
}

const inside = (root: string, rel: string): boolean => resolve(root, rel).startsWith(resolve(root) + sep)

// degraded rides BOTH arms: a repro's own output cannot tell a missing
// node_modules from a genuinely missing module — both print
// ERR_MODULE_NOT_FOUND and classify load-error; a dep reached from
// inside a test body, beside a dep-free test that passed, lands as
// runtime-error. The install's exit status is the ONE discriminator, so
// a refusal under a degraded install names it — or the operator reads an
// install failure as a property of the fix
export type FixVerify =
  | { ok: true; passes: Array<{ id: string; test_path: string }>; degraded?: string }
  | { ok: false; code: number; why: string; degraded?: string }

export function verifyFix(opts: {
  repo: string
  headSha: string
  verdict: Verdict
  verdictPath: string
  runMs?: number
  installMs?: number
}): FixVerify {
  const at = opts.headSha.slice(0, 12)
  const repros = join(dirname(opts.verdictPath), "repros")
  const plan = opts.verdict.blocked.map((b) => {
    const tp = b.repro?.test_path ?? ""
    let bytes: Buffer | null = null
    try {
      if (inside(repros, tp)) bytes = readFileSync(join(repros, tp))
    } catch {
      /* not kept */
    }
    return { id: b.id, severity: b.severity ?? "?", tp, bytes }
  })
  const lost = plan.filter((p) => !p.bytes)
  if (lost.length > 0) {
    return {
      ok: false,
      code: 2,
      why: `cannot be verified on ${at} — no kept repro for ${lost.map((p) => `${p.id} (${p.tp || "no repro.test_path"})`).join(", ")}; a finding is answered only by its own test`,
    }
  }
  const scratch = mkdtempSync(join(tmpdir(), "whl-verify-fix-"))
  const checkout = join(scratch, "head")
  const git = (...args: string[]) => execFileSync("git", ["-C", opts.repo, ...args], { stdio: ["ignore", "pipe", "pipe"] })
  let timeoutBin = true
  try {
    execFileSync("timeout", ["--version"], { stdio: "ignore" })
  } catch {
    timeoutBin = false
  }
  try {
    git("worktree", "add", "--detach", checkout, opts.headSha)
    let degraded: string | undefined
    if (existsSync(join(checkout, "package.json")) && runCapped(timeoutBin, (opts.installMs ?? 150_000) / 1000, "npm", ["ci", "--prefer-offline", "--no-audit", "--no-fund"], checkout, process.env).code !== 0) {
      degraded = "the verify checkout's deps install degraded — a repro that needs node_modules refuses as cannot-load"
    }
    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    const seconds = (opts.runMs ?? 20_000) / 1000
    const results = plan.map((p) => {
      const dest = join(checkout, p.tp)
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, p.bytes!)
      const run = () => outcomeOf(runCapped(timeoutBin, seconds, "node", ["--test", p.tp], checkout, env))
      const a = run()
      const b = run()
      return { id: p.id, severity: p.severity, tp: p.tp, state: settled(a, b), a, b }
    })
    const stuck = results.filter((r) => r.state !== "pass")
    if (stuck.length > 0) {
      return {
        ok: false,
        code: 2,
        why:
          `verified fix REFUSED on ${at} — ${stuck.length} of ${results.length} finding(s) not resolved (nothing merged):\n` +
          stuck.map((r) => `  ${r.id} (${r.severity}): its repro ${r.tp} ${STILL[r.state]}${r.state === "flaky" ? `: ${r.a} then ${r.b}` : ""}`).join("\n"),
        // every refusal, not only a "cannot load" one: the missing deps
        // surface under other states too (see FixVerify)
        ...(degraded ? { degraded } : {}),
      }
    }
    return { ok: true, passes: results.map(({ id, tp }) => ({ id, test_path: tp })), degraded }
  } catch (err) {
    return { ok: false, code: 2, why: `cannot verify on ${at} — ${err instanceof Error ? err.message.split("\n")[0] : String(err)}` }
  } finally {
    try {
      git("worktree", "remove", "--force", checkout)
    } catch {
      /* never added */
    }
    try {
      rmSync(scratch, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
  }
}

export function verifiedFixComment(opts: {
  pr: string
  verdict: Verdict
  headSha: string
  by: string
  passes: Array<{ id: string; test_path: string }>
}): string {
  const judged = (opts.verdict.head ?? "").slice(0, 12)
  const head = opts.headSha.slice(0, 12)
  const n = opts.passes.length
  return [
    `**ship-gate: MERGED — VERIFIED FIX — ${n} of ${n} finding(s) resolved by their own repros** *(by ${opts.by})*`,
    ``,
    `Verified fix — ${n} of ${n} findings resolved by their own repros; the fix commits were not re-reviewed.`,
    ``,
    `The last verdict rejected ${judged}. Each blocked finding's own repro test was re-run on a detached checkout of ${head} and passed twice. No lens read the commits after ${judged}:`,
    ``,
    ...opts.passes.map((p) => {
      const b = opts.verdict.blocked.find((x) => x.id === p.id)
      return `- **${p.id}** (${b?.severity ?? "?"}): ${b?.claim ?? ""} — repro \`${p.test_path}\` passes ×2`
    }),
    ``,
    `The reviewer's receipts stand (repros reproducible from the run dir); this merge is recorded as a verified fix, not a review.`,
  ].join("\n")
}
