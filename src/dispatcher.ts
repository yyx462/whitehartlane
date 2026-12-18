import { randomBytes } from "node:crypto"
import { resolve } from "node:path"
import { agentLadders, asLevel, defaultLevel, ladderWorker, refuseDirectModels, type Level } from "./models.ts"
import { defaultNotify, type NotifyFn } from "./notify.ts"
import { createRuntime, type AgentRuntime, type StartSessionOpts } from "./runtime.ts"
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

export async function dispatchTask(store: Store, req: DispatchRequest, deps: DispatchDeps = {}): Promise<DispatchResult> {
  const team = store.getTeam(req.to)
  if (!team) {
    const known = store.listTeams().map((t) => t.name).join(", ") || "(none)"
    throw new Error(`Unknown team "${req.to}". Available teams: ${known}`)
  }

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
      jevRunner: deps.jevRunner,
      onEvent: (kind, payload) => store.appendEvent(runId, kind, payload),
    }, ladders[level], level)
    try {
      const res = await worker.prompt(brief)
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
      store.appendEvent(runId, "error", { message: msg })
      store.updateRun(runId, { status: "failed", summary: msg })
      store.updateMessage(msgId, { status: "failed", result_text: msg })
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
