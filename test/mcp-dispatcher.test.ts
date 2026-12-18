import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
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

function parseToolJson(res: { content: Array<{ type: string; text?: string }> }) {
  return JSON.parse(res.content[0].text ?? "{}")
}

test("MCP server + dispatcher handles team_expose, team_list, team_ask sync/async, hop cap, and knowledge", async () => {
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

    const asyncAsk = parseToolJson(await client.callTool({
      name: "team_ask",
      arguments: { to: "fake-review", goal: "Async check", repo, mode: "worktree", wait: false },
    }))
    assert.equal(asyncAsk.status, "running")

    let polled: { message: { status: string; result_branch?: string } } | null = null
    for (let i = 0; i < 40; i++) {
      polled = parseToolJson(await client.callTool({ name: "team_poll", arguments: { msg_id: asyncAsk.msgId } }))
      if (polled?.message.status === "done") break
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.equal(polled?.message.status, "done")
    assert.ok(polled?.message.result_branch?.startsWith("whl-r-"))

    const capped = parseToolJson(await client.callTool({
      name: "team_ask",
      arguments: { to: "fake-review", goal: "Loop", repo, hop_count: 4 },
    }))
    assert.equal(capped.ok, false)
    assert.equal(capped.status, "needs_human")

    await client.callTool({
      name: "knowledge_publish",
      arguments: { topic: "auth retry", repo, body: "Never mutate auth.ts headers" },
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

test("MCP team_ask wires cwd and model overrides across readonly and worktree modes", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-mcp-repo-"))
  const altCwd = mkdtempSync(join(tmpdir(), "whl-mcp-cwd-"))
  const wtCwd = mkdtempSync(join(tmpdir(), "whl-mcp-wt-"))
  const store = openStore(":memory:")
  store.upsertTeam({
    name: "review-team",
    kind: "static",
    description: "Review team with default model",
    agent: "opencode",
    model: "zhipuai-coding-plan/glm-5.4",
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

    // 1. Default readonly: uses repo as cwd and team.model
    const res1 = parseToolJson(await client.callTool({
      name: "team_ask",
      arguments: { to: "review-team", goal: "Default check", repo },
    }))
    assert.equal(res1.ok, true)
    assert.equal(started[0].cwd, resolve(repo))
    assert.equal(started[0].model, "zhipuai-coding-plan/glm-5.4")
    assert.equal(store.getRun(res1.runId)?.cwd, resolve(repo))

    // 2. Readonly with explicit cwd + model override (including show/Orca mode)
    const res2 = parseToolJson(await client.callTool({
      name: "team_ask",
      arguments: {
        to: "review-team",
        goal: "Override check",
        repo,
        cwd: altCwd,
        model: "zhipuai-coding-plan/glm-5.3-flash",
        show: true,
      },
    }))
    assert.equal(res2.ok, true)
    assert.equal(started[1].cwd, resolve(altCwd))
    assert.equal(started[1].model, "zhipuai-coding-plan/glm-5.3-flash")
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

    // 4. Worktree mode with explicit cwd: uses explicit cwd and skips worktree allocation
    const res4 = parseToolJson(await client.callTool({
      name: "team_ask",
      arguments: {
        to: "review-team",
        goal: "WT explicit cwd",
        repo,
        cwd: altCwd,
        model: "minimax-cn-coding-plan/MiniMax-M4",
        mode: "worktree",
      },
    }))
    assert.equal(res4.ok, true)
    assert.equal(worktreeCalls, 1)
    assert.equal(started[3].cwd, resolve(altCwd))
    assert.equal(started[3].model, "minimax-cn-coding-plan/MiniMax-M4")
    assert.equal(res4.worktree, undefined)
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
