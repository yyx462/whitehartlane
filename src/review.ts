import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { mintJobId } from "./jobs.ts"
import { defaultNotify, type NotifyFn } from "./notify.ts"
import { asLevel, defaultLevel, refuseDirectModels, type Level } from "./models.ts"
import { runShell, runSpur, type SpurDeps, type SpurSpec } from "./spur.ts"
import type { EffortLevel, Store } from "./store.ts"

export type ReviewFinding = {
  lens: string
  severity: "P0" | "P1" | "P2" | "P3"
  file: string
  line: number
  claim: string
  fix_guarantee?: string
  repro_cmd?: string
  proof_status?: "proven" | "unproven" | "passed" | "flaky"
}

export type ReviewRequest = {
  repo: string
  base?: string
  agent?: string
  level?: Level
  effort?: EffortLevel | "auto"
  max_rounds?: number
  deadline_s?: number
  command?: string[]
}

export type ReviewResult = {
  ok: boolean
  verdict: "accept" | "reject" | "round_cap_reached" | "error"
  round: number
  maxRounds: number
  effort: EffortLevel
  modelsUsed: string[]
  diffMode: "full" | "delta"
  changedLines: number
  blocking: ReviewFinding[]
  advisory: ReviewFinding[]
  runId: string
  reason?: string
}

export type ReviewDeps = SpurDeps & { notify?: NotifyFn }

const DEADLINE_BY_EFFORT: Record<EffortLevel, number> = { low: 180, medium: 360, high: 600 }

function git(repo: string, args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] }).trim()
}

function detectBase(repo: string): string {
  for (const ref of ["origin/master", "origin/main", "master", "main"]) {
    try { git(repo, ["rev-parse", "--verify", ref]); return ref } catch {}
  }
  return "HEAD~1"
}

function countChangedLines(diff: string): number {
  let n = 0
  for (const line of diff.split("\n")) {
    if ((line.startsWith("+") && !line.startsWith("+++")) || (line.startsWith("-") && !line.startsWith("---"))) n++
  }
  return n
}

function extractFindings(lens: string, raw: string): ReviewFinding[] {
  const fenced = /```json\s*([\s\S]*?)```/i.exec(raw)?.[1] ?? raw
  const start = fenced.indexOf("[")
  const end = fenced.lastIndexOf("]")
  if (start === -1 || end <= start) return []
  try {
    const arr = JSON.parse(fenced.slice(start, end + 1)) as Array<Record<string, unknown>>
    if (!Array.isArray(arr)) return []
    return arr.map((f) => ({
      lens,
      severity: (["P0", "P1", "P2", "P3"].includes(String(f.severity)) ? String(f.severity) : "P2") as ReviewFinding["severity"],
      file: String(f.file ?? "unknown"),
      line: Number(f.line ?? 1) || 1,
      claim: String(f.claim ?? "").trim(),
      fix_guarantee: f.fix_guarantee ? String(f.fix_guarantee) : undefined,
      repro_cmd: f.repro_cmd ? String(f.repro_cmd) : undefined,
    })).filter((f) => f.claim.length > 0)
  } catch {
    return []
  }
}

export async function runPrReview(store: Store, req: ReviewRequest, deps: ReviewDeps = {}): Promise<ReviewResult> {
  const repo = resolve(req.repo)
  refuseDirectModels(req, "pr_review")
  const teamCard = store.getTeam("pr-review")
  const agent = req.agent ?? teamCard?.agent ?? "opencode"
  const maxRounds = Math.max(1, req.max_rounds ?? teamCard?.max_rounds ?? 2)

  // An explicit bypass — the pr-review card is `disabled`, or WHL_REVIEW_BYPASS=1. No lens runs, and the Blackboard says
  // so: the accept carries its reason and a review_bypassed event rather than passing as a real review (INV-4).
  if (process.env.WHL_REVIEW_BYPASS === "1" || teamCard?.disabled) {
    const runId = `r-${randomBytes(4).toString("hex")}`
    store.createRun({ id: runId, kind: "review", team: "pr-review", agent, cwd: repo, status: "done", job_id: mintJobId("pr-review", runId), job_type: "pr-review", summary: "pr_review bypassed (disabled)" })
    store.appendEvent(runId, "review_bypassed", { env: process.env.WHL_REVIEW_BYPASS === "1", disabled: Boolean(teamCard?.disabled) })
    return { ok: true, verdict: "accept", round: 0, maxRounds, effort: "low", modelsUsed: [], diffMode: "full", changedLines: 0, blocking: [], advisory: [], runId, reason: "pr_review bypassed (disabled)" }
  }

  const branch = git(repo, ["rev-parse", "--abbrev-ref", "HEAD"])
  const headSha = git(repo, ["rev-parse", "HEAD"])
  const base = req.base ?? detectBase(repo)

  const priorMetas = store.listRuns(50)
    .filter((r) => r.kind === "review" && r.cwd === repo)
    .flatMap((r) => store.listEvents(r.id).filter((e) => e.kind === "review_meta").map((e) => e.payload as Record<string, unknown>))
    .filter((m) => m.branch === branch)

  const priorRejects = priorMetas.filter((m) => m.verdict === "reject").length
  const round = priorRejects + 1

  if (priorRejects >= maxRounds) {
    const runId = `r-${randomBytes(4).toString("hex")}`
    store.createRun({ id: runId, kind: "review", team: "pr-review", agent, cwd: repo, status: "round_cap_reached", job_id: mintJobId("pr-review", runId), job_type: "pr-review", summary: `Cap ${maxRounds} reached on ${branch}` })
    store.appendEvent(runId, "review_meta", { branch, headSha, base, verdict: "round_cap_reached", round, maxRounds })
    ;(deps.notify ?? defaultNotify)("whl pr-review: round cap", `${branch} reached ${maxRounds} rejected rounds`, `whl:review-cap:${repo}:${branch}`)
    return { ok: false, verdict: "round_cap_reached", round, maxRounds, effort: "low", modelsUsed: [], diffMode: "full", changedLines: 0, blocking: [], advisory: [], runId, reason: `Round cap (${maxRounds}) reached` }
  }

  const lastMeta = priorMetas[0]
  let diffMode: "full" | "delta" = "full"
  let diff = ""
  if (typeof lastMeta?.headSha === "string" && lastMeta.headSha !== headSha) {
    try {
      diff = git(repo, ["diff", `${lastMeta.headSha}..HEAD`])
      diffMode = "delta"
    } catch {}
  }
  if (!diff && diffMode === "full") {
    try { diff = git(repo, ["diff", `${base}...HEAD`]) } catch {}
    if (!diff) diff = git(repo, ["diff", "HEAD"])
  }

  const changedLines = countChangedLines(diff)
  const reqEffort = req.effort ?? teamCard?.effort ?? "auto"
  const effort: EffortLevel = reqEffort === "auto" ? (changedLines <= 60 ? "low" : "medium") : reqEffort
  const level = asLevel(req.level, "pr_review level") ?? asLevel(teamCard?.level, "pr-review card level") ?? defaultLevel(effort)

  if (changedLines === 0) {
    const runId = `r-${randomBytes(4).toString("hex")}`
    store.createRun({ id: runId, kind: "review", team: "pr-review", agent, cwd: repo, status: "done", job_id: mintJobId("pr-review", runId), job_type: "pr-review", summary: "empty-diff accept" })
    store.appendEvent(runId, "review_meta", { branch, headSha, base, verdict: "accept", effort, round, changedLines: 0 })
    return { ok: true, verdict: "accept", round, maxRounds, effort, modelsUsed: [], diffMode, changedLines: 0, blocking: [], advisory: [], runId, reason: "empty-diff" }
  }

  const runDir = join(tmpdir(), `whl-rev-${randomBytes(4).toString("hex")}`)
  mkdirSync(runDir, { recursive: true })
  const diffPath = join(runDir, "diff.patch")
  writeFileSync(diffPath, diff, "utf8")

  const maxFindings = effort === "low" ? 2 : 3
  const diffSnippet = diff.length > 12_000 ? `${diff.slice(0, 12_000)}\n... [truncated; full diff at ${diffPath}]` : diff
  const preamble = [
    `Review the ${diffMode} diff on branch "${branch}" (${changedLines} changed lines). Full diff: ${diffPath}.`,
    `Return ONLY a JSON array (max ${maxFindings} items) of objects: {"severity":"P0"|"P1"|"P2"|"P3","file":"...","line":1,"claim":"...","fix_guarantee":"...","repro_cmd":"optional shell command that exits non-zero when the bug reproduces on HEAD"}.`,
    `If nothing is wrong, return []. Do NOT edit repo files. TIME BUDGET (this lens must end inside 10 minutes): (1) read the diff once; (2) for each decision the diff changes, search the repo for every other site that makes the same decision and read each site in full; (3) write AT MOST 2 repro commands and run each ONCE on HEAD — the proof gate re-runs every repro itself, so a second run or a hardened test buys nothing; (4) the moment a repro fails on HEAD, note that finding — never keep findings in your head until the end: a lens that runs out of time delivers nothing; (5) then return the JSON array and STOP — a third finding is not worth the lens's time. The deadline is a cliff, not a budget: finish before it by budgeting.`,
    "",
    "```diff",
    diffSnippet,
    "```",
  ].join("\n")

  const spec: SpurSpec = {
    name: "pr-review",
    agent,
    level,
    effort,
    max_rounds: maxRounds,
    slots: 3,
    deadline_s: req.deadline_s ?? DEADLINE_BY_EFFORT[effort],
    mode: "readonly",
    roots: [],
    command: req.command,
    stages: [{
      id: "lenses",
      topology: "parallel",
      preamble,
      units: [
        { id: "correctness", min_effort: "low", brief: "Lens CORRECTNESS: find real logic bugs, crashes, invariant breaks, or duplicated decisions." },
        { id: "tests", min_effort: "medium", brief: "Lens TESTS: find untested failure paths, edge cases, or missing assertions." },
        { id: "architecture", min_effort: "high", brief: "Lens ARCHITECTURE: find resource leaks, race conditions, or boundary breaks." },
      ],
    }],
  }

  try {
    const spurRes = await runSpur(store, spec, { repo, effort, level, runDir, runKind: "review", team: "pr-review" }, deps)
    if (!spurRes.ok) {
      return { ok: false, verdict: "error", round, maxRounds, effort, modelsUsed: spurRes.modelsUsed, diffMode, changedLines, blocking: [], advisory: [], runId: spurRes.runId, reason: spurRes.reason }
    }

    const seen = new Set<string>()
    const rawFindings: ReviewFinding[] = []
    for (const [k, text] of Object.entries(spurRes.outputs)) {
      const lens = k.split(".")[1] ?? k
      for (const f of extractFindings(lens, text)) {
        const key = `${f.file}:${f.line}:${f.claim.slice(0, 40)}`
        if (!seen.has(key)) { seen.add(key); rawFindings.push(f) }
      }
    }

    const blocking: ReviewFinding[] = []
    const advisory: ReviewFinding[] = []
    for (const f of rawFindings) {
      if ((f.severity === "P0" || f.severity === "P1") && f.repro_cmd) {
        const r1 = await runShell(f.repro_cmd, repo, {}, 15_000)
        const r2 = !r1.ok ? await runShell(f.repro_cmd, repo, {}, 15_000) : r1
        if (!r1.ok && !r2.ok) blocking.push({ ...f, proof_status: "proven" })
        else advisory.push({ ...f, proof_status: r1.ok ? "passed" : "flaky" })
      } else {
        advisory.push({ ...f, proof_status: "unproven" })
      }
    }

    const verdict: "accept" | "reject" = blocking.length > 0 ? "reject" : "accept"
    store.appendEvent(spurRes.runId, "review_meta", { branch, headSha, base, verdict, effort, models: spurRes.modelsUsed, round, changedLines, blockingCount: blocking.length, advisoryCount: advisory.length })
    store.publishKnowledge({
      id: `k-${randomBytes(4).toString("hex")}`,
      job_id: spurRes.jobId, run_id: spurRes.runId, author: "pr-review",
      repo,
      commit_sha: headSha,
      topic: `pr-review ${branch} round ${round}: ${verdict}`,
      files: [...new Set(rawFindings.map((f) => f.file))],
      body: `verdict=${verdict} effort=${effort} blocking=${blocking.length} advisory=${advisory.length}. ${blocking.map((b) => b.claim).join(" | ")}`.trim(),
    })

    return { ok: true, verdict, round, maxRounds, effort, modelsUsed: spurRes.modelsUsed, diffMode, changedLines, blocking, advisory, runId: spurRes.runId }
  } finally {
    rmSync(runDir, { recursive: true, force: true })
  }
}
