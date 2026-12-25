import { randomBytes } from "node:crypto"
import { resolve } from "node:path"
import { mintJobId } from "./jobs.ts"
import { createRuntime, type AgentRuntime, type StartSessionOpts } from "./runtime.ts"
import type { KnowledgeRecord, Store } from "./store.ts"

export type ConsultRequest = {
  question: string
  team?: string
  session_id?: string
  agent?: string
  repo?: string
  skip_cache?: boolean
  cache_only?: boolean
  deadline_ms?: number
}

export type ConsultSource = "cache" | "acp-fork" | "acp-load" | "fresh-readonly"

export type ConsultResult = {
  ok: boolean
  source: ConsultSource
  answer?: string
  cached_hits: KnowledgeRecord[]
  knowledge_id?: string
  session_id?: string
  run_id?: string
  reason?: string
}

export type ConsultDeps = {
  runtimeFactory?: (opts: Pick<StartSessionOpts, "agent" | "show">) => AgentRuntime
  jevRunner?: (prompt: string) => "allow" | "deny" | null
}

function buildConsultPrompt(question: string): string {
  return [
    "READ-ONLY CONSULT (do not edit or write any files).",
    "Answer concisely with file:line citations if relevant.",
    "",
    "Question:",
    question,
  ].join("\n")
}

export async function consultSession(
  store: Store,
  req: ConsultRequest,
  deps: ConsultDeps = {},
): Promise<ConsultResult> {
  const team = req.team ? store.getTeam(req.team) : null
  if (req.team && !team) {
    return { ok: false, source: "cache", cached_hits: [], reason: `Unknown team "${req.team}"` }
  }

  const targetSessionId = req.session_id ?? team?.session_id
  const agent = req.agent ?? team?.agent
  const repo = resolve(req.repo ?? team?.repo ?? process.cwd())
  const cached = req.skip_cache ? [] : store.searchKnowledge(req.question, { repo, caller_job_id: process.env.WHL_JOB_ID || undefined, limit: 5 })
  if (cached.length > 0) store.recordKnowledgeReads(cached.map((k) => k.id), { run_id: process.env.WHL_RUN_ID || undefined, job_id: process.env.WHL_JOB_ID || undefined, team: process.env.WHL_TEAM || req.team || "consult", query: req.question, via: "consult_cache" })

  if (req.cache_only || (cached.length > 0 && !req.team && !req.session_id)) {
    return {
      ok: true,
      source: "cache",
      cached_hits: cached,
      answer: cached[0]?.body,
    }
  }

  if (!agent) {
    return { ok: false, source: "cache", cached_hits: cached, reason: "Missing agent or team for live consult" }
  }

  const runId = `r-${randomBytes(4).toString("hex")}`
  const consultJobId = mintJobId(req.question, runId)
  const consultTeam = team?.name ?? "consult"
  store.createRun({
    id: runId,
    kind: "consult",
    team: consultTeam,
    agent,
    cwd: repo,
    session_id: targetSessionId,
    status: "running",
    job_id: consultJobId,
  })

  const prompt = buildConsultPrompt(req.question)
  const runtime = (deps.runtimeFactory ?? createRuntime)({ agent, show: false })
  let session: Awaited<ReturnType<AgentRuntime["start"]>> | undefined

  try {
    session = await runtime.start({
      agent,
      cwd: repo,
      mode: "readonly",
      allowedRoots: team?.roots ?? [],
      brief: prompt,
      forkSessionId: targetSessionId,
      command: team?.command,
      env: { WHL_JOB_ID: consultJobId, WHL_RUN_ID: runId, WHL_TEAM: consultTeam },
      deadlineMs: req.deadline_ms,
      jevRunner: deps.jevRunner,
      onEvent: (kind, payload) => store.appendEvent(runId, kind, payload),
    })

    const res = await session.prompt(prompt)
    const source: ConsultSource =
      session.sessionMode === "fork" ? "acp-fork"
        : session.sessionMode === "load" ? "acp-load"
          : "fresh-readonly"

    const knowledgeId = `k-${randomBytes(4).toString("hex")}`
    store.publishKnowledge({
      id: knowledgeId,
      session_id: targetSessionId ?? session.sessionId,
      repo,
      topic: req.question.slice(0, 80),
      files: [],
      body: res.text,
      job_id: consultJobId,
      run_id: runId,
      author: consultTeam,
      scope: "public",
    })
    store.updateRun(runId, { session_id: session.sessionId, status: "done", summary: res.text.slice(0, 500) })

    return {
      ok: true,
      source,
      answer: res.text,
      cached_hits: cached,
      knowledge_id: knowledgeId,
      session_id: session.sessionId,
      run_id: runId,
    }
  } catch (err) {
    const msg = (err as Error).message
    store.appendEvent(runId, "error", { message: msg })
    store.updateRun(runId, { status: "failed", summary: msg })
    return { ok: false, source: "fresh-readonly", cached_hits: cached, run_id: runId, reason: msg }
  } finally {
    await session?.stop().catch(() => {})
  }
}
