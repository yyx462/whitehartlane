import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { createWhlMcpServer } from "../src/mcp.ts"
import { dispatchTask } from "../src/dispatcher.ts"
import { acpRuntime, type StartSessionOpts } from "../src/runtime.ts"
import { openStore } from "../src/store.ts"

const fakeAgentPath = resolve(dirname(fileURLToPath(import.meta.url)), "fake-acp-agent.mjs")
process.env.WHL_MODELS = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures", "models.toml")

function parseToolJson(res: unknown) {
  const text = (res as { content?: Array<{ text?: string }> }).content?.[0]?.text
  return JSON.parse(text ?? "{}")
}

test("MCP server + dispatcher handles team_expose, team_list, team_ask sync/async with job_id grouping, hop cap, and knowledge", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-mcp-"))
  const store = openStore(":memory:")
  store.upsertTeam({
    name: "fake-review",
    kind: "static",
    description: "Fake ACP reviewer",
    agent: "custom",
    command: ["node", fakeAgentPath],
    skills: ["@yyx-ship"],
    roots: [],
    mode: "readonly",
    accepts_followup: false,
  })

  const server = createWhlMcpServer(store, {
    runtimeFactory: () => acpRuntime,
    worktreeFactory: (r, runId) => ({ cwd: r, branch: `whl-${runId}` }),
  })
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: "test-client", version: "1.0.0" })

  try {
    await Promise.all([server.connect(serverTx), client.connect(clientTx)])

    const exposed = parseToolJson(await client.callTool({
      name: "team_expose",
      arguments: {
        name: "pro-db",
        description: "DB specialist",
        repo,
        agent: "opencode",
        session_id: "ses_db",
        accepts_followup: true,
      },
    }))
    assert.equal(exposed.ok, true)

    const listed = parseToolJson(await client.callTool({ name: "team_list", arguments: {} }))
    assert.equal(listed.teams.length, 2)

    const asked = parseToolJson(await client.callTool({
      name: "team_ask",
      arguments: { to: "fake-review", goal: "Check diff", repo, wait: true },
    }))
    assert.equal(asked.ok, true)
    assert.equal(asked.status, "done")
    assert.match(asked.resultText, /@yyx-ship/)
    assert.match(store.getRun(asked.runId)?.job_id ?? "", /^\d{8}-\d{6}-check-diff$/, "a team_ask without job_id mints one from its goal")
    assert.equal(store.getRun(asked.runId)?.job_type, "solo")

    const swarmJob = "20261224-090000-swarm-one"
    const asyncAsk = parseToolJson(await client.callTool({
      name: "team_ask",
      arguments: { to: "fake-review", goal: "Async check", repo, mode: "worktree", wait: false, job_id: swarmJob },
    }))
    assert.equal(asyncAsk.status, "running")

    let polled: { message: { status: string; result_branch?: string }; run: { job_id: string; job_type: string } | null } | null = null
    for (let i = 0; i < 40; i++) {
      polled = parseToolJson(await client.callTool({ name: "team_poll", arguments: { msg_id: asyncAsk.msgId } }))
      if (polled?.message.status === "done") break
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.equal(polled?.message.status, "done")
    assert.ok(polled?.message.result_branch?.startsWith("whl-r-"))
    assert.equal(polled?.run?.job_id, swarmJob, "an explicit job_id is recorded on the run and comes back through team_poll")
    assert.equal(polled?.run?.job_type, "custom", "an explicit job the caller did not type is a custom job")

    const capped = parseToolJson(await client.callTool({
      name: "team_ask",
      arguments: { to: "fake-review", goal: "Loop", repo, hop_count: 4 },
    }))
    assert.equal(capped.ok, false)
    assert.equal(capped.status, "needs_human")

    await client.callTool({
      name: "knowledge_publish",
      arguments: { topic: "auth retry", repo, body: "Never mutate auth.ts headers", unlinked: true },
    })
    const k = parseToolJson(await client.callTool({
      name: "knowledge_search",
      arguments: { query: "auth retry", repo },
    }))
    assert.equal(k.results.length, 1)

    const consulted = parseToolJson(await client.callTool({
      name: "session_consult",
      arguments: { question: "auth retry", repo, cache_only: true },
    }))
    assert.equal(consulted.ok, true)
    assert.equal(consulted.source, "cache")
    assert.equal(consulted.cached_hits.length, 1)
  } finally {
    await client.close().catch(() => {})
    await server.close().catch(() => {})
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})

test("MCP team_ask takes a level, never a model: the card's level, a per-call level, and a direct model id is refused", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-mcp-repo-"))
  const altCwd = mkdtempSync(join(tmpdir(), "whl-mcp-cwd-"))
  const wtCwd = mkdtempSync(join(tmpdir(), "whl-mcp-wt-"))
  const store = openStore(":memory:")
  store.upsertTeam({
    name: "review-team",
    kind: "static",
    description: "Review team pinned to the simple ladder",
    agent: "opencode",
    level: "simple",
    skills: [],
    roots: [],
    mode: "readonly",
    accepts_followup: false,
  })

  const started: StartSessionOpts[] = []
  let worktreeCalls = 0
  const server = createWhlMcpServer(store, {
    runtimeFactory: () => ({
      async start(opts) {
        started.push(opts)
        return {
          sessionId: `ses-${started.length}`,
          sessionMode: "new",
          async prompt() {
            return { text: `ok:${opts.cwd}:${opts.model ?? "none"}`, stopReason: "end_turn" }
          },
          async stop() {},
        }
      },
    }),
    worktreeFactory: (_r, runId) => {
      worktreeCalls++
      return { cwd: wtCwd, branch: `whl-${runId}` }
    },
  })
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: "test-client", version: "1.0.0" })

  try {
    await Promise.all([server.connect(serverTx), client.connect(clientTx)])

    // 1. Default readonly: uses repo as cwd and the card's level (simple = first rung of the simple ladder)
    const res1 = parseToolJson(await client.callTool({
      name: "team_ask",
      arguments: { to: "review-team", goal: "Default check", repo },
    }))
    assert.equal(res1.ok, true)
    assert.equal(started[0].cwd, resolve(repo))
    assert.equal(started[0].model, "zhipuai-coding-plan/glm-5.3-flash")
    assert.equal(store.getRun(res1.runId)?.cwd, resolve(repo))
    assert.deepEqual(store.listEvents(res1.runId).filter((e) => e.kind === "model").map((e) => e.payload), [
      { model: "zhipuai-coding-plan/glm-5.3-flash", level: "simple", sessionId: "ses-1" },
    ])

    // 2. Readonly with explicit cwd + level override (including show/Orca mode)
    const res2 = parseToolJson(await client.callTool({
      name: "team_ask",
      arguments: {
        to: "review-team",
        goal: "Override check",
        repo,
        cwd: altCwd,
        level: "thinking",
        show: true,
      },
    }))
    assert.equal(res2.ok, true)
    assert.equal(started[1].cwd, resolve(altCwd))
    assert.equal(started[1].model, "zhipuai-coding-plan/glm-5.4")
    assert.equal(started[1].show, true)
    assert.equal(store.getRun(res2.runId)?.cwd, resolve(altCwd))

    // 3. Worktree mode without cwd: allocates worktree
    const res3 = parseToolJson(await client.callTool({
      name: "team_ask",
      arguments: { to: "review-team", goal: "WT default", repo, mode: "worktree" },
    }))
    assert.equal(res3.ok, true)
    assert.equal(worktreeCalls, 1)
    assert.equal(started[2].cwd, wtCwd)
    assert.equal(res3.worktree, wtCwd)

    // 4. Worktree mode with explicit cwd + a per-call level: uses explicit cwd and skips worktree allocation
    const res4 = parseToolJson(await client.callTool({
      name: "team_ask",
      arguments: {
        to: "review-team",
        goal: "WT explicit cwd",
        repo,
        cwd: altCwd,
        level: "thinking",
        mode: "worktree",
      },
    }))
    assert.equal(res4.ok, true)
    assert.equal(worktreeCalls, 1)
    assert.equal(started[3].cwd, resolve(altCwd))
    assert.equal(started[3].model, "zhipuai-coding-plan/glm-5.4")
    assert.equal(res4.worktree, undefined)

    // 5. A direct model id is refused before any session or worktree is created
    const res5 = await client.callTool({
      name: "team_ask",
      arguments: {
        to: "review-team",
        goal: "Direct model",
        repo,
        model: "minimax-cn-coding-plan/MiniMax-M4",
        mode: "worktree",
      },
    }) as { isError?: boolean; content: Array<{ text?: string }> }
    assert.equal(res5.isError, true)
    assert.match(res5.content[0].text ?? "", /team_ask\.model: whl refuses direct model ids/)
    assert.equal(started.length, 4)
    assert.equal(worktreeCalls, 1)
  } finally {
    await client.close().catch(() => {})
    await server.close().catch(() => {})
    store.close()
    rmSync(repo, { recursive: true, force: true })
    rmSync(altCwd, { recursive: true, force: true })
    rmSync(wtCwd, { recursive: true, force: true })
  }
})

test("a dispatched task that keeps working past the deadline finishes (r-7b0d4e3a)", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-dispatch-watchdog-"))
  const store = openStore(":memory:")
  store.upsertTeam({
    name: "worker",
    kind: "static",
    description: "Streams while it works",
    agent: "custom",
    command: ["node", fakeAgentPath],
    skills: [],
    roots: [],
    mode: "readonly",
    accepts_followup: false,
  })

  try {
    // dispatchTask passes no deadlineMs (its 600 s default is not test-waitable), so the test shortens the
    // budget the way a caller would: on the runtime it hands the dispatcher.
    const res = await dispatchTask(store, { to: "worker", goal: "[TEST_STREAM:1200:40] ship it", repo, wait: true }, {
      runtimeFactory: () => ({ start: (opts) => acpRuntime.start({ ...opts, deadlineMs: 500 }) }),
    })
    assert.equal(res.status, "done", res.reason)
    assert.equal(res.resultText, "streamed")
    assert.equal(store.getRun(res.runId!)?.status, "done")
  } finally {
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})

test("team_ask lints a caller's job_id against YYYYMMDD-HHMMSS-<slug>, types the run, and refuses a bad one before recording anything", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-mcp-job-"))
  const store = openStore(":memory:")
  for (const name of ["fake-review", "pr-review"]) {
    store.upsertTeam({ name, kind: "static", description: `Fake ${name}`, agent: "custom", command: ["node", fakeAgentPath], skills: [], roots: [], mode: "readonly", accepts_followup: false })
  }
  let starts = 0
  const server = createWhlMcpServer(store, {
    runtimeFactory: () => ({
      async start() {
        starts++
        return { sessionId: `s-${starts}`, sessionMode: "new", async prompt() { return { text: "ok", stopReason: "end_turn" } }, async stop() {} }
      },
    }),
  })
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: "test-client", version: "1.0.0" })
  type Reply = { isError?: boolean; content: Array<{ text?: string }> }
  const ask = (args: Record<string, unknown>) =>
    client.callTool({ name: "team_ask", arguments: { to: "fake-review", repo, wait: true, ...args } }) as Promise<Reply>
  const runOf = (r: Reply) => store.getRun(parseToolJson(r).runId as string)
  try {
    await Promise.all([server.connect(serverTx), client.connect(clientTx)])

    // Omitted: minted from the goal (@skills dropped) and typed solo — a standalone run gets a readable title, never a bare "worker".
    const minted = runOf(await ask({ goal: "@tdd Check diff" }))
    assert.match(minted?.job_id ?? "", /^\d{8}-\d{6}-check-diff$/)
    assert.equal(minted?.job_type, "solo")

    // Explicit: kept verbatim; typed as given, else custom because the caller grouped it themselves.
    const typed = runOf(await ask({ goal: "Ship it", job_id: "20261224-090000-nightly-eta", job_type: "gantt" }))
    assert.equal(typed?.job_id, "20261224-090000-nightly-eta")
    assert.equal(typed?.job_type, "gantt")
    assert.equal(runOf(await ask({ goal: "Ship it", job_id: "20261224-090000-nightly-eta" }))?.job_type, "custom")
    const review = runOf(await ask({ goal: "Review it", job_id: "20261224-090000-pr-review", job_type: "pr-review" }))
    assert.equal(review?.job_type, "pr-review", "the pr-review card name is a legal slug when the job IS a pr review")

    // Refused before any message, run, or session: other shapes, generic words, Team Card names, unknown types.
    const before = { messages: store.listMessages(50).length, runs: store.listRuns(50).length, starts }
    for (const bad of [
      { job_id: "job-alpha" },
      { job_id: "20261224-fix-modal" },
      { job_id: "20261224-090000-test" },
      { job_id: "20261224-090000-fake-review" },
      { job_id: "20261224-090000-pr-review" },
      { job_type: "history" },
      { job_type: "bogus" },
    ]) {
      const refused = await ask({ goal: "Anything", ...bad })
      assert.equal(refused.isError, true, JSON.stringify(bad))
      assert.match(refused.content[0].text ?? "", /job_id|job_type/, JSON.stringify(bad))
    }
    assert.deepEqual(
      { messages: store.listMessages(50).length, runs: store.listRuns(50).length, starts },
      before,
      "a refused job_id/job_type records no message, run, or session",
    )
  } finally {
    await client.close().catch(() => {})
    await server.close().catch(() => {})
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})

test("team_ask accepts ad-hoc role tags (with explicit mode) and <card>:<role> inheritance without a separate role column", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-adhoc-role-"))
  const store = openStore(":memory:")
  store.upsertTeam({
    name: "emil-ui",
    kind: "static",
    description: "UI preset",
    agent: "custom",
    command: ["node", fakeAgentPath],
    skills: ["@animate"],
    roots: ["/tmp/extra-root"],
    mode: "worktree",
    accepts_followup: false,
  })
  const seen: Array<{ agent: string; mode: string; roots: string[]; env?: Record<string, string>; brief: string }> = []
  const deps = {
    runtimeFactory: () => ({
      async start(opts: { agent: string; mode: string; allowedRoots: string[]; env?: Record<string, string>; brief: string }) {
        seen.push({ agent: opts.agent, mode: opts.mode, roots: opts.allowedRoots, env: opts.env, brief: opts.brief })
        return { sessionId: `s-${seen.length}`, sessionMode: "new" as const, async prompt() { return { text: "ok", stopReason: "end_turn" } }, async stop() {} }
      },
    }),
    worktreeFactory: (r: string) => ({ cwd: r, reused: true }),
  }

  try {
    // 1. Ad-hoc role with explicit mode: runs.team & WHL_TEAM carry the role tag directly (case preserved for acronyms like IAA).
    const r1 = await dispatchTask(store, { to: "sql-optimizer", goal: "Tune query", repo, mode: "worktree", wait: true }, deps)
    assert.equal(r1.ok, true)
    assert.equal(store.getRun(r1.runId!)?.team, "sql-optimizer")
    assert.equal(seen[0].agent, "opencode")
    assert.equal(seen[0].mode, "worktree")
    assert.equal(seen[0].env?.WHL_TEAM, "sql-optimizer")

    const r2 = await dispatchTask(store, { to: "IAA", goal: "Check inter-annotator agreement", repo, mode: "readonly", wait: true }, deps)
    assert.equal(r2.ok, true)
    assert.equal(store.getRun(r2.runId!)?.team, "IAA")
    assert.equal(seen[1].env?.WHL_TEAM, "IAA")

    // 2. Scoped preset card (<card>:<role>) inherits card roots/skills/agent/mode while stamping the scoped name.
    const r3 = await dispatchTask(store, { to: "emil-ui:popover", goal: "Polish popover", repo, wait: true }, deps)
    assert.equal(r3.ok, true)
    assert.equal(store.getRun(r3.runId!)?.team, "emil-ui:popover")
    assert.equal(seen[2].agent, "custom")
    assert.deepEqual(seen[2].roots, ["/tmp/extra-root"])
    assert.match(seen[2].brief, /^@animate/)
    assert.equal(seen[2].env?.WHL_TEAM, "emil-ui:popover")

    // 3. Typo protection: unknown name WITHOUT explicit mode is rejected.
    await assert.rejects(
      () => dispatchTask(store, { to: "emil_ui", goal: "Typo", repo, wait: true }, deps),
      /Unknown team "emil_ui"/,
    )

    // 4. Format lint: spaces, 1-char, >24-char, or invalid card suffix are rejected even with mode.
    for (const badTo of ["a", "has space", "this-role-tag-is-way-too-long-for-pill", "emil-ui:bad tag", "emil-ui:a:b"]) {
      await assert.rejects(
        () => dispatchTask(store, { to: badTo, goal: "Bad", repo, mode: "readonly", wait: true }, deps),
        /Unknown team/,
        badTo,
      )
    }
  } finally {
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})

test("dispatchTask supports explicit agent override (including :profile) and rejects invalid agent before recording anything", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-dispatch-agent-"))
  const store = openStore(":memory:")
  const prevModels = process.env.WHL_MODELS
  const modelsPath = join(repo, "models.toml")
  writeFileSync(modelsPath, [
    `[agents.opencode]`,
    `thinking = ["glm-5.4"]`,
    `simple = ["glm-5.3-flash"]`,
    `[agents."opencode:minimax"]`,
    `thinking = ["MiniMax-M4"]`,
    `simple = ["MiniMax-M3.1-Flash"]`,
    `[agents.agy]`,
    `thinking = ["gemini-4-neon-high"]`,
    `simple = ["gemini-4-neon-low"]`,
    `[agents.grok]`,
    `thinking = ["grok-4.7"]`,
    `simple = ["grok-4.7"]`,
  ].join("\n"))
  process.env.WHL_MODELS = modelsPath
  const calls: Array<{ agent: string; model?: string }> = []
  const deps = {
    runtimeFactory: () => ({
      async start(opts: { agent: string; model?: string }) {
        calls.push({ agent: opts.agent, model: opts.model })
        return { sessionId: `s-${calls.length}`, sessionMode: "new" as const, async prompt() { return { text: "ok", stopReason: "end_turn" } }, async stop() {} }
      },
    }),
  }
  try {
    for (const [to, agent, expectedModel] of [
      ["neon", "agy", "gemini-4-neon-high"],
      ["grok", "grok", "grok-4.7"],
      ["minimax", "opencode:minimax", "MiniMax-M4"],
    ] as const) {
      const r = await dispatchTask(store, { to, agent, goal: "Propose", repo, mode: "readonly", wait: true }, deps)
      assert.equal(r.ok, true, r.reason)
      assert.equal(store.getRun(r.runId!)?.agent, agent)
      assert.equal(calls.at(-1)?.agent, agent)
      assert.equal(calls.at(-1)?.model, expectedModel)
    }

    const before = { runs: store.listRuns(50).length, messages: store.listMessages(50).length }
    await assert.rejects(
      () => dispatchTask(store, { to: "bad", agent: "opencode:BAD", goal: "Fail", repo, mode: "readonly", wait: true }, deps),
      /Invalid agent "opencode:BAD"/,
    )
    assert.deepEqual({ runs: store.listRuns(50).length, messages: store.listMessages(50).length }, before)
  } finally {
    if (prevModels === undefined) delete process.env.WHL_MODELS
    else process.env.WHL_MODELS = prevModels
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})
