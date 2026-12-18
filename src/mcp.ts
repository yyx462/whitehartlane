import { createHash, randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { z } from "zod"
import { consultSession, type ConsultDeps } from "./consult.ts"
import { dispatchTask, type DispatchDeps } from "./dispatcher.ts"
import { LEVELS } from "./models.ts"
import { runPrReview, type ReviewDeps } from "./review.ts"
import { runSpur, type SpurDeps, type SpurSpec } from "./spur.ts"
import type { Store } from "./store.ts"
import { diffWorktree, reapAllWorktrees, reapWorktree } from "./worktree.ts"

const LEVEL = z.enum(LEVELS).optional().describe('model tier — "thinking" (large model) or "simple" (small model); default: simple at effort low, else thinking')
const NO_MODEL = z.string().optional().describe("REFUSED: whl never takes a model id — pass level instead (ladders live in ~/.config/whl/models.toml; see: whl models)")
const NO_LADDER = z.array(z.string()).optional().describe("REFUSED: the ladder is global (~/.config/whl/models.toml) — drop this argument")

function codeHash(path: string): string {
  try {
    return createHash("sha1").update(readFileSync(path)).digest("hex")
  } catch {
    return ""
  }
}

export function createWhlMcpServer(store: Store, deps: DispatchDeps & ConsultDeps & SpurDeps & ReviewDeps = {}): McpServer {
  const entry = process.argv[1]
  const loadedCode = entry ? codeHash(entry) : ""
  const jsonText = (data: unknown) => {
    const stale = loadedCode && entry && codeHash(entry) !== loadedCode
    const body = stale ? { ...(data as object), stale: `stale whl server: ${entry} on disk no longer matches the code this server is running; restart the whl MCP server before debugging a failure` } : data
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
      description: "Send a bounded task to another team via the Blackboard and run it with deterministic permissions.",
      inputSchema: {
        to: z.string().min(1),
        goal: z.string().min(1),
        repo: z.string().min(1),
        cwd: z.string().optional(),
        level: LEVEL,
        model: NO_MODEL,
        mode: z.enum(["readonly", "worktree"]).optional(),
        files: z.array(z.string()).optional(),
        constraints: z.array(z.string()).optional(),
        expected_output: z.string().optional(),
        wait: z.boolean().optional(),
        hop_count: z.number().int().min(1).optional(),
        show: z.boolean().optional(),
        keep: z.boolean().optional(),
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
      description: "Check the status and result of a queued or running team_ask message.",
      inputSchema: { msg_id: z.string().min(1) },
    },
    async ({ msg_id }) => {
      const message = store.getMessage(msg_id)
      if (!message) return jsonText({ ok: false, error: `Message "${msg_id}" not found` })
      const run = message.run_id ? store.getRun(message.run_id) : null
      return jsonText({ ok: true, message, run })
    },
  )

  server.registerTool(
    "knowledge_publish",
    {
      description: "Publish a concise knowledge note from a pro session into the shared FTS5 Blackboard.",
      inputSchema: {
        topic: z.string().min(1),
        repo: z.string().min(1),
        body: z.string().min(1),
        commit_sha: z.string().optional(),
        files: z.array(z.string()).optional(),
        session_id: z.string().optional(),
      },
    },
    async ({ topic, repo, body, commit_sha, files, session_id }) => {
      const id = `k-${randomBytes(4).toString("hex")}`
      store.publishKnowledge({ id, topic, repo, body, commit_sha, files: files ?? [], session_id })
      return jsonText({ ok: true, id })
    },
  )

  server.registerTool(
    "knowledge_search",
    {
      description: "Search shared knowledge notes published by past or live pro sessions.",
      inputSchema: {
        query: z.string(),
        repo: z.string().optional(),
        limit: z.number().int().min(1).max(50).optional(),
      },
    },
    async ({ query, repo, limit }) => jsonText({ results: store.searchKnowledge(query, { repo, limit }) }),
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

  server.registerTool(
    "spur_run",
    {
      description: "Run a multi-stage Spur workflow (gate, solo, parallel, exchange) from a TOML file or inline spec.",
      inputSchema: {
        spur_path: z.string().optional(),
        spec: z.record(z.unknown()).optional(),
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
