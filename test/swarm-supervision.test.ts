import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { createWhlMcpServer } from "../src/mcp.ts"
import { acpRuntime } from "../src/runtime.ts"
import { runSpur } from "../src/spur.ts"
import { openStore } from "../src/store.ts"

const fakeAgentPath = resolve(dirname(fileURLToPath(import.meta.url)), "fake-acp-agent.mjs")
process.env.WHL_MODELS = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures", "models.toml")

function parseToolJson(res: unknown) {
  const text = (res as { content?: Array<{ text?: string }> }).content?.[0]?.text
  return JSON.parse(text ?? "{}")
}

test("swarm supervision: batch team_poll with wait_s, live pid/session_id, and team_abort on a stalled worker", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-swarm-sup-"))
  const store = openStore(":memory:")
  store.upsertTeam({
    name: "fake-worker",
    kind: "static",
    description: "Fake ACP worker",
    agent: "custom",
    command: ["node", fakeAgentPath],
    skills: [],
    roots: [],
    mode: "readonly",
    accepts_followup: false,
  })
  const server = createWhlMcpServer(store, { runtimeFactory: () => acpRuntime })
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: "test-client", version: "1.0.0" })

  try {
    await Promise.all([server.connect(serverTx), client.connect(clientTx)])

    const w1 = parseToolJson(await client.callTool({
      name: "team_ask",
      arguments: { to: "fake-worker", goal: "[TEST_STREAM:300:50] fast worker", repo, wait: false },
    }))
    const w2 = parseToolJson(await client.callTool({
      name: "team_ask",
      arguments: { to: "fake-worker", goal: "[TEST_STALL] stuck worker", repo, wait: false },
    }))
    assert.equal(w1.status, "running")
    assert.equal(w2.status, "running")

    const batch = parseToolJson(await client.callTool({
      name: "team_poll",
      arguments: { msg_ids: [w1.msgId, w2.msgId], wait_s: 5 },
    }))
    assert.equal(batch.ok, true)
    assert.equal(batch.items.length, 2)
    const item1 = batch.items.find((x: { msg_id: string }) => x.msg_id === w1.msgId)
    const item2 = batch.items.find((x: { msg_id: string }) => x.msg_id === w2.msgId)
    assert.equal(item1.message.status, "done")
    assert.equal(item2.message.status, "running")
    assert.ok(item2.run.session_id, "session_id is populated while still running")
    assert.ok(typeof item2.health.pid === "number" && item2.health.pid > 0, "pid is tracked in health")

    const aborted = parseToolJson(await client.callTool({
      name: "team_abort",
      arguments: { id: w2.msgId, reason: "stalled with zero progress" },
    }))
    assert.equal(aborted.ok, true)
    assert.equal(aborted.status, "aborted")
    assert.equal(aborted.killed, true)

    await new Promise((r) => setTimeout(r, 350))
    assert.equal(store.getRun(w2.runId)?.status, "aborted")
    assert.equal(store.getMessage(w2.msgId)?.status, "aborted")
    assert.match(store.getMessage(w2.msgId)?.result_text ?? "", /stalled with zero progress/)
  } finally {
    await client.close().catch(() => {})
    await server.close().catch(() => {})
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})

test("batch team_poll ignores already-terminal msg_ids and waits for remaining running workers", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-poll-active-"))
  const store = openStore(":memory:")
  store.upsertTeam({
    name: "fake-worker",
    kind: "static",
    description: "Fake ACP worker",
    agent: "custom",
    command: ["node", fakeAgentPath],
    skills: [],
    roots: [],
    mode: "readonly",
    accepts_followup: false,
  })
  const server = createWhlMcpServer(store, { runtimeFactory: () => acpRuntime })
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: "test-client", version: "1.0.0" })

  try {
    await Promise.all([server.connect(serverTx), client.connect(clientTx)])

    const w1 = parseToolJson(await client.callTool({
      name: "team_ask",
      arguments: { to: "fake-worker", goal: "[TEST_STREAM:250:50] fast", repo, wait: false },
    }))
    const w2 = parseToolJson(await client.callTool({
      name: "team_ask",
      arguments: { to: "fake-worker", goal: "[TEST_STREAM:1600:50] slow", repo, wait: false },
    }))

    const p1 = parseToolJson(await client.callTool({
      name: "team_poll",
      arguments: { msg_ids: [w1.msgId, w2.msgId], wait_s: 5 },
    }))
    assert.equal(p1.all_done, false)
    assert.equal(p1.items.find((x: { msg_id: string }) => x.msg_id === w1.msgId).message.status, "done")
    assert.equal(p1.items.find((x: { msg_id: string }) => x.msg_id === w2.msgId).message.status, "running")

    const tStart = Date.now()
    const p2 = parseToolJson(await client.callTool({
      name: "team_poll",
      arguments: { msg_ids: [w1.msgId, w2.msgId], wait_s: 5 },
    }))
    const waitedMs = Date.now() - tStart
    assert.ok(waitedMs >= 400, `expected team_poll to wait for running worker w2, but returned in ${waitedMs}ms`)
    assert.equal(p2.all_done, true)
    assert.equal(p2.items.find((x: { msg_id: string }) => x.msg_id === w2.msgId).message.status, "done")

    const tDone = Date.now()
    const p3 = parseToolJson(await client.callTool({
      name: "team_poll",
      arguments: { msg_ids: [w1.msgId, w2.msgId], wait_s: 5 },
    }))
    assert.ok(Date.now() - tDone < 400, "already-all-done poll should return immediately")
    assert.equal(p3.all_done, true)
  } finally {
    await client.close().catch(() => {})
    await server.close().catch(() => {})
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})

test("spur parallel stage in worktree mode isolates each unit in its own worktree", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-spur-wt-"))
  const store = openStore(":memory:")
  const seenCwds: Record<string, string> = {}
  try {
    const res = await runSpur(store, {
      name: "parallel-coders",
      agent: "custom",
      effort: "medium",
      max_rounds: 1,
      slots: 2,
      deadline_s: 30,
      mode: "worktree",
      roots: [],
      command: ["node", fakeAgentPath],
      stages: [{
        id: "impl",
        topology: "parallel",
        units: [
          { id: "api", brief: "build api" },
          { id: "ui", brief: "build ui" },
        ],
      }],
    }, { repo }, {
      runtimeFactory: () => ({
        async start(opts) {
          seenCwds[opts.brief] = opts.cwd
          return acpRuntime.start(opts)
        },
      }),
      worktreeFactory: (r, id) => {
        const dir = join(r, `.wt-${id}`)
        mkdirSync(dir, { recursive: true })
        return { cwd: dir, branch: `whl-${id}`, kind: "git" }
      },
    })

    assert.equal(res.ok, true)
    assert.notEqual(seenCwds["build api"], seenCwds["build ui"])
    assert.ok(seenCwds["build api"]?.includes("-api"))
    assert.ok(seenCwds["build ui"]?.includes("-ui"))
    assert.ok(res.stages[0].worktrees?.api?.branch?.includes("-api"))
    assert.ok(res.stages[0].worktrees?.ui?.branch?.includes("-ui"))
  } finally {
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})
