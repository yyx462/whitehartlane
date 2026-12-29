import { createHash, randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { z } from "zod"
import { consultSession, type ConsultDeps } from "./consult.ts"
import { abortTask, dispatchTask, summarizeRunHealth, type DispatchDeps } from "./dispatcher.ts"
import { JOB_TYPES } from "./jobs.ts"
import { LEVELS } from "./models.ts"
import { runPrReview, type ReviewDeps } from "./review.ts"
import { runSpur, type SpurDeps, type SpurSpec } from "./spur.ts"
import { KNOWLEDGE_SCOPES, type Store } from "./store.ts"
import { diffWorktree, reapAllWorktrees, reapWorktree } from "./worktree.ts"

const LEVEL = z.enum(LEVELS).optional().describe('model tier — "thinking" (large model) or "simple" (small model); default: simple at effort low, else thinking')
const NO_MODEL = z.string().optional().describe("REFUSED: whl never takes a model id — pass level instead (ladders live in ~/.config/whl/models.toml; see: whl models)")
const NO_LADDER = z.array(z.string()).optional().describe("REFUSED: the ladder is global (~/.config/whl/models.toml) — drop this argument")

const codeHash = (path: string): string => {
  try { return createHash("sha1").update(readFileSync(path)).digest("hex") } catch { return "" }
}

export function createWhlMcpServer(store: Store, deps: DispatchDeps & ConsultDeps & SpurDeps & ReviewDeps = {}): McpServer {
  const entry = process.argv[1]
  const loadedCode = entry ? codeHash(entry) : ""
  const jsonText = (data: unknown) => {
    const body = loadedCode && entry && codeHash(entry) !== loadedCode ? { ...(data as object), stale: `stale whl server: ${entry} on disk no longer matches the code this server is running; restart the whl MCP server before debugging a failure` } : data
    return { content: [{ type: "text" as const, text: JSON.stringify(body, null, 2) }] }
  }
  const server = new McpServer({ name: "whl", version: "2.0.0-alpha.1" })

  server.registerTool(
    "team_list",
    {
      description: "List available specialist teams (static Team Cards and live exposed sessions).",
      inputSchema: {
        kind: z.enum(["static", "live"]).optional(),
        repo: z.string().optional(),
      },
    },
    async ({ kind, repo }) => jsonText({ teams: store.listTeams({ kind, repo }) }),
  )

  server.registerTool(
    "team_expose",
    {
      description: "Expose the current agent session as a discoverable live team on the local Blackboard.",
      inputSchema: {
        name: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
        description: z.string().min(1),
        repo: z.string().min(1),
        agent: z.string().min(1),
        session_id: z.string().optional(),
        accepts_followup: z.boolean().optional(),
      },
    },
    async ({ name, description, repo, agent, session_id, accepts_followup }) => {
      store.upsertTeam({
        name,
        kind: "live",
        description,
        agent,
        skills: [],
        roots: [],
        mode: "readonly",
        repo,
        session_id,
        accepts_followup: accepts_followup ?? false,
      })
      return jsonText({ ok: true, team: store.getTeam(name) })
    },
  )

  server.registerTool(
    "team_ask",
    {
      description: "Spawn a specialist worker on the Blackboard (ACP default; isolated gwt worktree for writers). For swarms, call multiple times with wait=false then supervise via team_poll.",
      inputSchema: {
        to: z.string().min(1).describe('Worker role tag or Team Card: pass a compact 2..24-char topic role (e.g. "tests", "correctness", "data", "verification", "benchmark", "IAA", "sql-optimizer", "sql-debugger") with explicit mode, a card from team_list ("worker", "emil-ui"), or "<card>:<role>" (e.g. "emil-ui:popover")'),
        goal: z.string().min(1).describe("Self-contained brief: open with invocable @skills if needed, exact files/seams owned, and done criteria"),
        repo: z.string().min(1).describe("Absolute path to the target repo or trunk worktree"),
        cwd: z.string().optional().describe("Explicit working directory (skips worktree allocation if set)"),
        agent: z.string().optional().describe('Target harness (opencode | agy | grok | claude | codex | gemini | pi | custom) or <harness>:<profile> ladder (e.g. "opencode:minimax")'),
        level: LEVEL,
        model: NO_MODEL,
        mode: z.enum(["readonly", "worktree"]).optional().describe('"worktree" allocates an isolated git/gwt worktree for edits; "readonly" for research'),
        files: z.array(z.string()).optional().describe("Relevant file paths for the worker"),
        constraints: z.array(z.string()).optional().describe("Hard constraints / out-of-scope boundaries"),
        expected_output: z.string().optional().describe("Exact artifact/summary format expected back"),
        wait: z.boolean().optional().describe("Set false for parallel swarm fan-out (returns msgId immediately; supervise with team_poll)"),
        job_id: z.string().optional().describe("Group this run with related runs under one job on the Blackboard: YYYYMMDD-HHMMSS-<slug>, slug 3..24 kebab chars that says what the job does (not worker/test/a Team Card name). Omitted: minted from the goal"),
        job_type: z.enum(JOB_TYPES).optional().describe('Kind of job: "solo" (default when job_id is omitted), "custom" (default when you pass job_id), "partners", "seminar", "council", "gantt", "pr-review"'),
        hop_count: z.number().int().min(1).optional(),
        show: z.boolean().optional().describe("Orca PTY mode in Herdr (human takeover only; leave false for programmatic swarms)"),
        keep: z.boolean().optional().describe("Keep Orca PTY tab open after completion"),
      },
    },
    async (args) => {
      const res = await dispatchTask(store, args, deps)
      return jsonText(res)
    },
  )

  server.registerTool(
    "team_poll",
    {
      description: "Supervise one or more async team_ask workers: returns status, live tool activity, silence/stall warnings, and results. Set wait_s (e.g. 20-30) to block until a worker finishes or stalls.",
      inputSchema: {
        msg_id: z.string().min(1).optional().describe("Single message id to poll"),
        msg_ids: z.array(z.string().min(1)).optional().describe("Batch of message ids to supervise together"),
        wait_s: z.number().int().min(0).max(60).optional().describe("Seconds to wait until any tracked worker finishes or raises stall_warning (default 0)"),
      },
    },
    async ({ msg_id, msg_ids, wait_s }) => {
      const ids = msg_ids?.length ? msg_ids : (msg_id ? [msg_id] : [])
      if (!ids.length) return jsonText({ ok: false, error: "Provide msg_id or msg_ids" })
      const deadline = Date.now() + (wait_s ?? 0) * 1000
      const inspect = () => ids.map((id) => {
        const message = store.getMessage(id)
        const run = message?.run_id ? store.getRun(message.run_id) : null
        const health = run ? summarizeRunHealth(store, run.id) : null
        return { msg_id: id, message, run, health }
      })
      let items = inspect()
      const active = new Set(items.filter((x) => x.message?.status === "running").map((x) => x.msg_id))
      while (Date.now() < deadline && active.size > 0 && items.filter((x) => active.has(x.msg_id)).every((x) => x.message?.status === "running" && !x.health?.stall_warning)) {
        await new Promise((r) => setTimeout(r, 1000))
        items = inspect()
      }
      if (msg_id && !msg_ids?.length) {
        const [one] = items
        if (!one.message) return jsonText({ ok: false, error: `Message "${msg_id}" not found` })
        return jsonText({ ok: true, message: one.message, run: one.run, health: one.health })
      }
      return jsonText({ ok: true, all_done: items.every((x) => x.message?.status !== "running"), items })
    },
  )

  server.registerTool(
    "team_abort",
    {
      description: "Kill a stalled or off-track worker by msg_id or run_id, preserving its partial progress and worktree so you can summarize the failure and re-dispatch cleanly.",
      inputSchema: {
        id: z.string().min(1).describe("msg_id (m-...) or run_id (r-...) to abort"),
        reason: z.string().optional().describe("Why the worker is being aborted (recorded in Blackboard)"),
      },
    },
    async ({ id, reason }) => jsonText(abortTask(store, id, reason)),
  )

  const ambientLineage = () => ({ job_id: process.env.WHL_JOB_ID || undefined, run_id: process.env.WHL_RUN_ID || undefined, team: process.env.WHL_TEAM || undefined })

  server.registerTool(
    "knowledge_publish",
    {
      description: "Publish a concise knowledge note from a pro session into the shared FTS5 Blackboard.",
      inputSchema: {
        topic: z.string().min(1), repo: z.string().min(1), body: z.string().min(1),
        commit_sha: z.string().optional(), files: z.array(z.string()).optional(), session_id: z.string().optional(),
        job_id: z.string().optional().describe("Job id this note belongs to (auto-stamped from WHL_JOB_ID inside spawned workers; REFUSED when none resolves and unlinked is not set)"),
        run_id: z.string().optional().describe("Run id of the writer (auto-stamped from WHL_RUN_ID inside spawned workers)"),
        author: z.string().optional().describe("Writer label (auto-stamped from WHL_TEAM inside spawned workers)"),
        scope: z.enum(KNOWLEDGE_SCOPES).optional().describe('Visibility: "job" (working scratchpad, default inside spawned workers) or "public" (durable institutional memory, default for coordinators)'),
        unlinked: z.boolean().optional().describe("Set true only for a deliberate job-less note. Without a job_id from the caller or the ambient WHL_JOB_ID, a publish is REFUSED"),
      },
    },
    async ({ topic, repo, body, commit_sha, files, session_id, job_id, run_id, author, scope, unlinked }) => {
      const amb = ambientLineage(), id = `k-${randomBytes(4).toString("hex")}`
      store.publishKnowledge({ id, topic, repo, body, commit_sha, files: files ?? [], session_id, job_id: job_id ?? amb.job_id, run_id: run_id ?? amb.run_id, author: author ?? amb.team, scope: scope ?? (amb.job_id ? "job" : "public"), unlinked })
      return jsonText({ ok: true, id })
    },
  )

  server.registerTool(
    "knowledge_search",
    {
      description: "Search shared knowledge notes (returns public notes plus your own job's scratchpad notes by default).",
      inputSchema: {
        query: z.string(), repo: z.string().optional(),
        job_id: z.string().optional().describe("Optional filter to notes published under one job_id"),
        reader_job_id: z.string().optional().describe("Job id of the caller for read lineage (auto-stamped from WHL_JOB_ID inside workers)"),
        reader: z.string().optional().describe("Reader label for read lineage (auto-stamped from WHL_TEAM inside workers)"),
        include_all_jobs: z.boolean().optional().describe("Set true to include private job-scoped scratch notes from other jobs"),
        limit: z.number().int().min(1).max(50).optional(),
      },
    },
    async ({ query, repo, job_id, reader_job_id, reader, include_all_jobs, limit }) => {
      const amb = ambientLineage(), callerJobId = reader_job_id ?? amb.job_id
      const results = store.searchKnowledge(query, { repo, job_id, caller_job_id: callerJobId, include_all_jobs, limit })
      if (results.length > 0) store.recordKnowledgeReads(results.map((r) => r.id), { run_id: amb.run_id, job_id: callerJobId ?? job_id, team: reader ?? amb.team ?? "coordinator", query, via: "search" })
      return jsonText({ results })
    },
  )

  server.registerTool(
    "session_consult",
    {
      description: "Consult shared knowledge notes first or ask a live/recent pro session read-only (ACP fork/load) and cache the answer.",
      inputSchema: {
        question: z.string().min(1),
        team: z.string().optional(),
        session_id: z.string().optional(),
        agent: z.string().optional(),
        repo: z.string().optional(),
        skip_cache: z.boolean().optional(),
        cache_only: z.boolean().optional(),
      },
    },
    async (args) => jsonText(await consultSession(store, args, deps)),
  )

  const SPUR_SPEC = z.object({
    name: z.string().min(1),
    agent: z.string().default("opencode"),
    level: z.enum(LEVELS).optional(),
    effort: z.enum(["low", "medium", "high"]).default("medium"),
    max_rounds: z.number().int().min(1).default(2),
    slots: z.number().int().min(1).default(3),
    deadline_s: z.number().int().min(10).default(600),
    mode: z.enum(["readonly", "worktree"]).default("readonly"),
    roots: z.array(z.string()).default([]),
    type: z.enum(JOB_TYPES).optional().describe('Kind of job this spur is: "gantt", "partners", "seminar", "council", "solo", "custom" (default); a review run is always "pr-review"'),
    stages: z.array(z.record(z.unknown())).min(1).describe('Array of stages: {id, topology:"gate"|"solo"|"parallel"|"exchange", depends_on?, run|brief|units|members, preamble?, check?}'),
  }).passthrough().optional().describe("Inline SpurSpec (use when no spur_path TOML exists); parallel + mode='worktree' isolates each unit in its own worktree")

  server.registerTool(
    "spur_run",
    {
      description: "Run a multi-stage Spur workflow (gate, solo, parallel, exchange) from a TOML file or inline spec. Use exchange for direct agent-to-agent debate/handoff.",
      inputSchema: {
        spur_path: z.string().optional(),
        spec: SPUR_SPEC,
        repo: z.string().min(1),
        level: LEVEL,
        model: NO_MODEL,
        fallback_models: NO_LADDER,
        effort: z.enum(["low", "medium", "high"]).optional(),
        max_rounds: z.number().int().min(1).optional(),
        slots: z.number().int().min(1).optional(),
        deadline_s: z.number().int().min(10).optional(),
      },
    },
    async ({ spur_path, spec, ...opts }) => {
      const target = spur_path ?? (spec as unknown as SpurSpec | undefined)
      if (!target) return jsonText({ ok: false, error: "Provide spur_path or spec" })
      return jsonText(await runSpur(store, target, opts, deps))
    },
  )

  server.registerTool(
    "pr_review",
    {
      description: "Run smart, cheap configurable pre-merge PR review with delta diffs, round cap, effort scaling, and proof gates.",
      inputSchema: {
        repo: z.string().min(1),
        base: z.string().optional(),
        agent: z.string().optional(),
        level: LEVEL,
        model: NO_MODEL,
        fallback_models: NO_LADDER,
        effort: z.enum(["low", "medium", "high", "auto"]).optional(),
        max_rounds: z.number().int().min(1).optional(),
        deadline_s: z.number().int().min(10).optional(),
      },
    },
    async (args) => jsonText(await runPrReview(store, args, deps)),
  )

  server.registerTool(
    "worktree_diff",
    {
      description: "Inspect git diff stat/patch and untracked files for a whl run or message worktree.",
      inputSchema: {
        id: z.string().min(1),
        stat_only: z.boolean().optional(),
        base: z.string().optional(),
      },
    },
    async ({ id, stat_only, base }) => jsonText(diffWorktree(store, id, { statOnly: stat_only, base })),
  )

  server.registerTool(
    "worktree_reap",
    {
      description: "Remove a finished whl worktree (by run/message id) or all finished worktrees (all=true).",
      inputSchema: {
        id: z.string().optional(),
        all: z.boolean().optional(),
        force: z.boolean().optional(),
      },
    },
    async ({ id, all, force }) => {
      if (all) return jsonText(reapAllWorktrees(store, { force }))
      if (!id) return jsonText({ ok: false, error: "Provide id or all=true" })
      return jsonText(reapWorktree(store, id, { force }))
    },
  )

  return server
}

export async function startStdioMcpServer(store: Store, deps: DispatchDeps = {}): Promise<void> {
  const server = createWhlMcpServer(store, deps)
  const transport = new StdioServerTransport()
  await server.connect(transport)
}
