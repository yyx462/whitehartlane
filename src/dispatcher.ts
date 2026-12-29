import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { join, resolve } from "node:path"
import { mintJobId, validateJobId, validateJobType, type JobType } from "./jobs.ts"
import { agentLadders, asLevel, defaultLevel, ladderWorker, refuseDirectModels, type Level } from "./models.ts"
import { defaultNotify, type NotifyFn } from "./notify.ts"
import { baseAgent, createRuntime, isValidAgent, VALID_AGENTS, type AgentRuntime, type StartSessionOpts } from "./runtime.ts"
import type { RunMode, Store, TeamRecord } from "./store.ts"
import { allocateWorktree, type WorktreeAllocation } from "./worktree.ts"

export const MAX_HOPS = 3

export type DispatchRequest = {
  to: string
  from_team?: string
  parent_id?: string
  goal: string
  repo: string
  cwd?: string
  agent?: string
  level?: Level
  branch?: string
  mode?: RunMode
  files?: string[]
  constraints?: string[]
  expected_output?: string
  hop_count?: number
  wait?: boolean
  show?: boolean
  keep?: boolean
  resume_session_id?: string
  job_id?: string
  job_type?: JobType
}

export type DispatchResult = {
  ok: boolean
  msgId: string
  runId?: string
  status: string
  reason?: string
  resultText?: string
  sessionId?: string
  worktree?: string
}

export type DispatchDeps = {
  runtimeFactory?: (opts: Pick<StartSessionOpts, "agent" | "show" | "keep">) => AgentRuntime
  worktreeFactory?: (repo: string, runId: string) => WorktreeAllocation
  jevRunner?: (prompt: string) => "allow" | "deny" | null
  notify?: NotifyFn
}

export function buildWorkerPrompt(req: DispatchRequest, team: TeamRecord): string {
  const parts: string[] = []
  if (team.skills.length) parts.push(team.skills.join(" "))
  parts.push(`## Goal\n${req.goal}`)
  parts.push(`## Scope\nrepo: ${req.repo}${req.cwd ? `\ncwd: ${resolve(req.cwd)}` : ""}\nmode: ${req.mode ?? team.mode}${req.branch ? `\nbranch: ${req.branch}` : ""}`)
  if (req.files?.length) parts.push(`## Files\n${req.files.map((f) => `- ${f}`).join("\n")}`)
  if (req.constraints?.length) parts.push(`## Constraints\n${req.constraints.map((c) => `- ${c}`).join("\n")}`)
  if (req.expected_output) parts.push(`## Expected Output\n${req.expected_output}`)
  return parts.join("\n\n")
}

const ROLE_TAG = /^[A-Za-z0-9][A-Za-z0-9_-]{1,23}$/

function resolveTarget(store: Store, to: string, mode?: RunMode, agent?: string): TeamRecord {
  if (agent !== undefined && !isValidAgent(agent)) throw new Error(`Invalid agent "${agent}" — expected one of ${[...VALID_AGENTS].join(", ")} (optional :profile)`)
  const withAgent = (t: TeamRecord): TeamRecord => agent ? { ...t, agent, ...(baseAgent(agent) !== "custom" ? { command: undefined } : {}) } : t
  const exact = store.getTeam(to)
  if (exact) return withAgent(exact)
  const i = to.indexOf(":"), base = i > 0 ? store.getTeam(to.slice(0, i)) : null
  if (base && ROLE_TAG.test(to.slice(i + 1))) return withAgent({ ...base, name: to })
  if ((mode === "readonly" || mode === "worktree") && ROLE_TAG.test(to)) {
    return { name: to, kind: "static", description: "ad-hoc role", agent: agent ?? "opencode", skills: [], roots: [], mode, accepts_followup: false, updated_at: 0 }
  }
  const known = store.listTeams().map((t) => t.name).join(", ") || "(none)"
  throw new Error(`Unknown team "${to}". Available cards: ${known} — or pass mode ("readonly" | "worktree") with a 2..24-char role tag (e.g. "tests", "sql-optimizer", "IAA")`)
}

export async function dispatchTask(store: Store, req: DispatchRequest, deps: DispatchDeps = {}): Promise<DispatchResult> {
  const team = resolveTarget(store, req.to, req.mode, req.agent)

  const msgId = `m-${randomBytes(4).toString("hex")}`
  const mode: RunMode = req.mode ?? team.mode
  const hopCount = req.hop_count ?? 1

  if (hopCount > MAX_HOPS) {
    store.enqueueMessage({
      id: msgId,
      parent_id: req.parent_id,
      from_team: req.from_team,
      to_team: team.name,
      repo: req.repo,
      branch: req.branch,
      mode,
      goal: req.goal,
      files: req.files ?? [],
      constraints: req.constraints ?? [],
      expected_output: req.expected_output,
      hop_count: hopCount,
      status: "needs_human",
      result_text: `Hop limit (${MAX_HOPS}) exceeded — Decision Gate paused for human review.`,
    })
    ;(deps.notify ?? defaultNotify)(
      "whl Decision Gate: hop limit",
      `${req.to} exceeded ${MAX_HOPS} hops (${msgId}): ${req.goal.slice(0, 120)}`,
      `whl:hop:${req.to}`,
    )
    return { ok: false, msgId, status: "needs_human", reason: "hop-limit-exceeded" }
  }

  refuseDirectModels(req, "team_ask")
  const ladders = agentLadders(team.agent)
  const level = asLevel(req.level, "team_ask level") ?? asLevel(team.level, `team card "${team.name}" level`) ?? defaultLevel(team.effort ?? "medium")

  const runId = `r-${randomBytes(4).toString("hex")}`
  // One owner of the run's job (INV-3): an explicit job_id must already be the YYYYMMDD-HHMMSS-<slug> contract and may
  // not wear a Team Card's name; an omitted one is minted from the goal. A grouped job is "custom" unless the caller types it.
  const jobType = validateJobType(req.job_type, "team_ask job_type") ?? (req.job_id ? "custom" : "solo")
  const jobId = req.job_id
    ? validateJobId(req.job_id, store.listTeams({ kind: "static" }).map((t) => t.name).filter((n) => n !== "pr-review" || jobType !== "pr-review"))
    : mintJobId(req.goal, runId)
  store.enqueueMessage({
    id: msgId,
    parent_id: req.parent_id,
    from_team: req.from_team,
    to_team: team.name,
    repo: req.repo,
    branch: req.branch,
    mode,
    goal: req.goal,
    files: req.files ?? [],
    constraints: req.constraints ?? [],
    expected_output: req.expected_output,
    hop_count: hopCount,
    status: "running",
    run_id: runId,
  })

  let cwd = resolve(req.cwd ?? req.repo)
  let worktree: string | undefined
  let resultBranch: string | undefined

  if (mode === "worktree" && !req.cwd) {
    const alloc = (deps.worktreeFactory ?? allocateWorktree)(req.repo, runId)
    cwd = alloc.cwd
    if (alloc.branch) {
      worktree = alloc.cwd
      resultBranch = alloc.branch
    }
    if (alloc.note) store.appendEvent(runId, "worktree_note", { note: alloc.note })
  }

  store.createRun({
    id: runId,
    kind: team.spur_path ? "spur" : "task",
    team: team.name,
    agent: team.agent,
    cwd,
    worktree,
    status: "running",
    job_id: jobId,
    job_type: jobType,
  })

  const brief = buildWorkerPrompt({ ...req, mode }, team)
  const runtime = (deps.runtimeFactory ?? createRuntime)({ agent: team.agent, show: req.show, keep: req.keep })

  const execute = async (): Promise<DispatchResult> => {
    const worker = ladderWorker(runtime, {
      agent: team.agent,
      cwd,
      mode,
      allowedRoots: team.roots,
      brief,
      resumeSessionId: req.resume_session_id,
      show: req.show,
      keep: req.keep,
      command: team.command,
      env: { WHL_JOB_ID: jobId, WHL_RUN_ID: runId, WHL_TEAM: team.name },
      jevRunner: deps.jevRunner,
      onEvent: (kind, payload) => {
        store.appendEvent(runId, kind, payload)
        if (kind === "model") {
          const sid = (payload as { sessionId?: string })?.sessionId
          if (sid) store.updateRun(runId, { session_id: sid })
        }
      },
    }, ladders[level], level, () => store.getRun(runId)?.status === "aborted")
    try {
      const res = await worker.prompt(brief)
      if (store.getRun(runId)?.status === "aborted") {
        return { ok: false, msgId, runId, status: "aborted", reason: store.getRun(runId)?.summary, worktree }
      }
      store.updateRun(runId, { session_id: worker.sessionId, status: "done", summary: res.text.slice(0, 500) })
      store.updateMessage(msgId, { status: "done", result_text: res.text, result_branch: resultBranch })
      return {
        ok: true,
        msgId,
        runId,
        status: "done",
        resultText: res.text,
        sessionId: worker.sessionId,
        worktree,
      }
    } catch (err) {
      const msg = (err as Error).message
      if (store.getRun(runId)?.status === "aborted") {
        return { ok: false, msgId, runId, status: "aborted", reason: store.getRun(runId)?.summary, worktree }
      }
      store.appendEvent(runId, "error", { message: msg })
      store.updateRun(runId, { status: "failed", summary: msg.slice(0, 500) })
      store.updateMessage(msgId, { status: "failed", result_text: msg, result_branch: resultBranch })
      if (req.wait === false) {
        ;(deps.notify ?? defaultNotify)(
          `whl async run failed: ${team.name}`,
          `${runId}: ${msg.slice(0, 160)}`,
          `whl:fail:${team.name}:${runId}`,
        )
      }
      return { ok: false, msgId, runId, status: "failed", reason: msg, worktree }
    } finally {
      await worker.stop()
    }
  }

  if (req.wait === false) {
    void execute()
    return { ok: true, msgId, runId, status: "running", worktree }
  }
  return await execute()
}

export type RunHealth = {
  elapsed_s: number
  silent_s: number
  tool_calls: number
  last_tool?: string
  last_preview?: string
  last_phase?: string
  pid?: number
  stall_warning: boolean
}

export function summarizeRunHealth(store: Store, runId: string, now = Date.now()): RunHealth | null {
  const run = store.getRun(runId)
  if (!run) return null
  const events = store.listEvents(runId)
  let lastEvAt = run.updated_at || run.created_at
  let toolCalls = 0
  let lastTool: string | undefined
  let lastPreview: string | undefined
  let lastPhase: string | undefined
  let pid: number | undefined
  for (const ev of events) {
    lastEvAt = Math.max(lastEvAt, ev.created_at)
    const p = (ev.payload ?? {}) as Record<string, unknown>
    if (ev.kind === "init" && typeof p.pid === "number") pid = p.pid
    if (ev.kind === "session_update") {
      const k = typeof p.kind === "string" ? p.kind : undefined
      if (k) lastPhase = k
      if (k === "tool_call") {
        toolCalls++
        if (typeof p.title === "string" && p.title) lastTool = p.title
      } else if (k === "tool_call_update" && typeof p.title === "string" && p.title) {
        lastTool = p.title
      }
      if (typeof p.preview === "string" && p.preview) lastPreview = p.preview
    }
  }
  const endAt = run.status === "running" ? now : (run.updated_at || lastEvAt)
  const elapsed_s = Math.max(0, Math.round((endAt - run.created_at) / 1000))
  const silent_s = run.status === "running" ? Math.max(0, Math.round((now - lastEvAt) / 1000)) : 0
  const stall_warning = run.status === "running" && (silent_s >= 90 || (elapsed_s >= 180 && toolCalls === 0))
  return { elapsed_s, silent_s, tool_calls: toolCalls, last_tool: lastTool, last_preview: lastPreview, last_phase: lastPhase, pid, stall_warning }
}

export function abortTask(store: Store, id: string, reason = "aborted by orchestrator") {
  const msg = store.getMessage(id)
  const run = msg?.run_id ? store.getRun(msg.run_id) : store.getRun(id)
  if (!run) return { ok: false, id, status: "not_found", reason: `Run or message "${id}" not found` }
  const health = summarizeRunHealth(store, run.id)
  let killed = false
  if (health?.pid) {
    try { process.kill(health.pid, "SIGTERM"); killed = true } catch {}
  } else if (run.session_id && /^t[0-9a-z]+$/i.test(run.session_id)) {
    const hc = process.env.HC_BIN || (process.env.HOME ? join(process.env.HOME, ".local", "bin", "hc") : "hc")
    try { execFileSync(hc, ["kill", run.session_id], { encoding: "utf8", timeout: 5000 }); killed = true } catch {}
  }
  let dirty = ""
  if (run.worktree && existsSync(run.worktree)) {
    try { dirty = execFileSync("git", ["status", "--short"], { cwd: run.worktree, encoding: "utf8", timeout: 5000 }).trim() } catch {}
  }
  const partialBits = [
    health ? `${health.elapsed_s}s, ${health.tool_calls} tools` : "",
    health?.last_tool ? `last_tool=${health.last_tool}` : "",
    health?.last_preview ? `preview=${health.last_preview.slice(-120)}` : "",
    dirty ? `worktree_changes=${dirty.replace(/\n/g, "; ").slice(0, 160)}` : "",
  ].filter(Boolean).join(" | ")
  const summary = `aborted: ${reason}${partialBits ? ` [partial: ${partialBits}]` : ""}`
  store.appendEvent(run.id, "aborted", { reason, killed, pid: health?.pid, partial: partialBits })
  store.updateRun(run.id, { status: "aborted", summary: summary.slice(0, 500) })
  if (msg) store.updateMessage(msg.id, { status: "aborted", result_text: summary })
  return { ok: true, id, runId: run.id, msgId: msg?.id, status: "aborted", killed, partial: partialBits, worktree: run.worktree }
}
