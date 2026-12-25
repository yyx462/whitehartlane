import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { createWhlMcpServer } from "../src/mcp.ts"
import { runSpur, type SpurSpec } from "../src/spur.ts"
import { openStore } from "../src/store.ts"
import type { StartSessionOpts } from "../src/runtime.ts"

process.env.WHL_MODELS = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures", "models.toml")

function parseToolJson(res: unknown) {
  const text = (res as { content?: Array<{ text?: string }> }).content?.[0]?.text
  return JSON.parse(text ?? "{}")
}

test("legacy knowledge table migrates cleanly with job_id/run_id/author and knowledge_reads audit table", () => {
  const dir = mkdtempSync(join(tmpdir(), "whl-k-mig-"))
  const dbPath = join(dir, "whl.db")
  const legacy = new DatabaseSync(dbPath)
  legacy.exec(`CREATE TABLE knowledge (
    id TEXT PRIMARY KEY, session_id TEXT, repo TEXT NOT NULL, commit_sha TEXT, topic TEXT NOT NULL,
    files_json TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL
  )`)
  legacy.exec("CREATE VIRTUAL TABLE knowledge_fts USING fts5(id UNINDEXED, topic, repo, body)")
  legacy.prepare("INSERT INTO knowledge (id, repo, topic, files_json, body, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run("k-old", "/repo/a", "legacy-note", "[]", "old knowledge body", 100)
  legacy.prepare("INSERT INTO knowledge_fts (id, topic, repo, body) VALUES (?, ?, ?, ?)")
    .run("k-old", "legacy-note", "/repo/a", "old knowledge body")
  legacy.close()

  try {
    const store = openStore(dbPath)
    try {
      const legacyHits = store.searchKnowledge("legacy-note")
      assert.equal(legacyHits.length, 1)
      assert.equal(legacyHits[0].job_id, undefined)
      assert.equal(legacyHits[0].author, undefined)

      store.publishKnowledge({
        id: "k-new",
        repo: "/repo/a",
        topic: "new-note",
        files: ["src/a.ts"],
        body: "fresh lineage note",
        job_id: "20261225-120000-check-lineage",
        run_id: "r-writer1",
        author: "research",
      })
      const filtered = store.searchKnowledge("", { job_id: "20261225-120000-check-lineage" })
      assert.deepEqual(filtered.map((k) => k.id), ["k-new"])
      assert.equal(filtered[0].author, "research")
      assert.equal(filtered[0].run_id, "r-writer1")

      store.recordKnowledgeReads(["k-new", "k-new", "k-old"], {
        run_id: "r-reader1",
        job_id: "20261225-120000-check-lineage",
        team: "worker",
        query: "lineage",
        via: "search",
      })
      const reads = store.listKnowledgeReads("k-new")
      assert.equal(reads.length, 1, "duplicate ids in one search batch are deduplicated")
      assert.equal(reads[0].reader_run_id, "r-reader1")
      assert.equal(reads[0].reader_team, "worker")
      assert.equal(reads[0].via, "search")
      assert.equal(store.listKnowledgeReads().length, 2)
    } finally {
      store.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("MCP knowledge_publish/search and session_consult auto-stamp ambient WHL_* env lineage and log reads", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-k-mcp-"))
  const store = openStore(":memory:")
  store.upsertTeam({
    name: "dev",
    kind: "static",
    description: "Dev worker",
    agent: "opencode",
    level: "simple",
    skills: [],
    roots: [],
    mode: "readonly",
    accepts_followup: false,
  })
  const started: StartSessionOpts[] = []
  const server = createWhlMcpServer(store, {
    runtimeFactory: () => ({
      async start(opts) {
        started.push(opts)
        return {
          sessionId: `ses-${started.length}`,
          sessionMode: "new",
          async prompt() { return { text: "ok", stopReason: "end_turn" } },
          async stop() {},
        }
      },
    }),
  })
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: "test-lineage", version: "1.0.0" })

  const prevJob = process.env.WHL_JOB_ID
  const prevRun = process.env.WHL_RUN_ID
  const prevTeam = process.env.WHL_TEAM
  try {
    await Promise.all([server.connect(serverTx), client.connect(clientTx)])

    // 1. team_ask injects WHL_JOB_ID, WHL_RUN_ID, WHL_TEAM into worker env
    const jobId = "20261225-130000-lineage-check"
    const asked = parseToolJson(await client.callTool({
      name: "team_ask",
      arguments: { to: "dev", goal: "Inspect auth", repo, job_id: jobId, job_type: "partners" },
    }))
    assert.equal(asked.ok, true)
    assert.deepEqual(started[0].env, { WHL_JOB_ID: jobId, WHL_RUN_ID: asked.runId, WHL_TEAM: "dev" })

    // 2. Worker calling knowledge_publish inherits ambient env automatically
    process.env.WHL_JOB_ID = jobId
    process.env.WHL_RUN_ID = asked.runId
    process.env.WHL_TEAM = "dev"
    const pub = parseToolJson(await client.callTool({
      name: "knowledge_publish",
      arguments: { topic: "auth-findings", repo, body: "Token expires in 15m" },
    }))
    assert.equal(pub.ok, true)

    // 3. Another worker calling knowledge_search logs a search read with its ambient env
    process.env.WHL_RUN_ID = "r-reader2"
    process.env.WHL_TEAM = "reviewer"
    const found = parseToolJson(await client.callTool({
      name: "knowledge_search",
      arguments: { query: "Token expires", repo, job_id: jobId },
    }))
    assert.equal(found.results.length, 1)
    assert.equal(found.results[0].job_id, jobId)
    assert.equal(found.results[0].run_id, asked.runId)
    assert.equal(found.results[0].author, "dev")

    // 4. session_consult cache hit logs a consult_cache read
    process.env.WHL_RUN_ID = "r-consult3"
    process.env.WHL_TEAM = "research"
    const consulted = parseToolJson(await client.callTool({
      name: "session_consult",
      arguments: { question: "Token expires", repo, cache_only: true },
    }))
    assert.equal(consulted.source, "cache")

    const reads = store.listKnowledgeReads(pub.id)
    assert.equal(reads.length, 2)
    assert.equal(reads[0].via, "search")
    assert.equal(reads[0].reader_run_id, "r-reader2")
    assert.equal(reads[0].reader_team, "reviewer")
    assert.equal(reads[1].via, "consult_cache")
    assert.equal(reads[1].reader_run_id, "r-consult3")
    assert.equal(reads[1].reader_team, "research")
  } finally {
    if (prevJob === undefined) delete process.env.WHL_JOB_ID; else process.env.WHL_JOB_ID = prevJob
    if (prevRun === undefined) delete process.env.WHL_RUN_ID; else process.env.WHL_RUN_ID = prevRun
    if (prevTeam === undefined) delete process.env.WHL_TEAM; else process.env.WHL_TEAM = prevTeam
    await client.close().catch(() => {})
    await server.close().catch(() => {})
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})

test("spur DAG stamps job_id/run_id/author on stage knowledge and logs spur_inject reads for downstream workers", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-k-spur-"))
  const store = openStore(":memory:")
  const envs: Array<Record<string, string> | undefined> = []
  const spec: SpurSpec = {
    name: "dag-lineage",
    agent: "opencode",
    level: "simple",
    effort: "medium",
    max_rounds: 1,
    slots: 2,
    deadline_s: 30,
    mode: "readonly",
    roots: [],
    type: "gantt",
    stages: [
      { id: "s0", topology: "solo", brief: "Produce baseline" },
      { id: "s1", topology: "solo", depends_on: ["s0"], brief: "Consume baseline" },
    ],
  }
  try {
    const res = await runSpur(store, spec, { repo }, {
      runtimeFactory: () => ({
        async start(opts) {
          envs.push(opts.env)
          return {
            sessionId: `ses-${envs.length}`,
            sessionMode: "new",
            async prompt(text) { return { text: `done:${text.slice(0, 20)}`, stopReason: "end_turn" } },
            async stop() {},
          }
        },
      }),
    })
    assert.equal(res.ok, true)
    assert.equal(envs.length, 2)
    assert.equal(envs[0]?.WHL_JOB_ID, res.jobId)
    assert.equal(envs[0]?.WHL_TEAM, "dag-lineage:s0")
    assert.equal(envs[1]?.WHL_TEAM, "dag-lineage:s1")

    const notes = store.searchKnowledge("", { job_id: res.jobId })
    assert.equal(notes.length, 2)
    const s0Note = notes.find((n) => n.topic === "spur:dag-lineage:s0")
    assert.ok(s0Note, "s0 note published under job_id")
    assert.equal(s0Note.author, "s0")
    assert.equal(s0Note.run_id, `${res.runId}-s0`)

    const s0Reads = store.listKnowledgeReads(s0Note.id)
    assert.equal(s0Reads.length, 1, "s1 worker recorded spur_inject read of s0 note")
    assert.equal(s0Reads[0].via, "spur_inject")
    assert.equal(s0Reads[0].reader_run_id, `${res.runId}-s1`)
    assert.equal(s0Reads[0].reader_job_id, res.jobId)
    assert.equal(s0Reads[0].reader_team, "dag-lineage:s1")
  } finally {
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})

test("knowledge scope isolates job-private scratchpad notes from other jobs, supports promote to public, and deletes cleanly from FTS5", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-k-scope-"))
  const store = openStore(":memory:")
  const server = createWhlMcpServer(store)
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: "test-scope", version: "1.0.0" })

  const prevJob = process.env.WHL_JOB_ID
  const prevRun = process.env.WHL_RUN_ID
  const prevTeam = process.env.WHL_TEAM
  try {
    await Promise.all([server.connect(serverTx), client.connect(clientTx)])
    const jobA = "20261225-140000-alpha-job"
    const jobB = "20261225-140500-beta-job"

    // 1. Spawned worker inside jobA defaults to scope="job"
    process.env.WHL_JOB_ID = jobA
    process.env.WHL_RUN_ID = "r-a1"
    process.env.WHL_TEAM = "worker"
    const pubInner = parseToolJson(await client.callTool({
      name: "knowledge_publish",
      arguments: { topic: "wip-schema", repo, body: "ALPHA_SECRET_WIP draft column layout" },
    }))
    assert.equal(pubInner.ok, true)

    // 2. Top-level coordinator (no WHL_JOB_ID) defaults to scope="public", even when tagging job_id
    delete process.env.WHL_JOB_ID
    delete process.env.WHL_RUN_ID
    delete process.env.WHL_TEAM
    const pubPublic = parseToolJson(await client.callTool({
      name: "knowledge_publish",
      arguments: { topic: "verified-rule", repo, job_id: jobA, body: "PUBLIC_DURABLE_FACT verified rule" },
    }))
    assert.equal(pubPublic.ok, true)

    // 3. Another job (jobB) sees ONLY public notes, never jobA's scratchpad
    process.env.WHL_JOB_ID = jobB
    process.env.WHL_RUN_ID = "r-b1"
    process.env.WHL_TEAM = "research"
    const bScratch = parseToolJson(await client.callTool({
      name: "knowledge_search",
      arguments: { query: "ALPHA_SECRET_WIP", repo },
    }))
    assert.equal(bScratch.results.length, 0, "jobB must not see jobA's job-scoped scratch note")

    const bConsult = parseToolJson(await client.callTool({
      name: "session_consult",
      arguments: { question: "ALPHA_SECRET_WIP", repo, cache_only: true },
    }))
    assert.equal(bConsult.cached_hits.length, 0, "session_consult cache must not leak other job's scratch notes")

    const bPublic = parseToolJson(await client.callTool({
      name: "knowledge_search",
      arguments: { query: "PUBLIC_DURABLE_FACT", repo },
    }))
    assert.equal(bPublic.results.length, 1, "jobB sees public notes")

    // 4. Sibling inside jobA sees its own job-scoped note
    process.env.WHL_JOB_ID = jobA
    process.env.WHL_RUN_ID = "r-a2"
    const aSelf = parseToolJson(await client.callTool({
      name: "knowledge_search",
      arguments: { query: "ALPHA_SECRET_WIP", repo },
    }))
    assert.equal(aSelf.results.length, 1, "sibling in jobA sees jobA's scratch note")
    assert.equal(aSelf.results[0].scope, "job")

    // 5. include_all_jobs escape hatch lets jobB inspect cross-job scratch explicitly
    process.env.WHL_JOB_ID = jobB
    const bForensic = parseToolJson(await client.callTool({
      name: "knowledge_search",
      arguments: { query: "ALPHA_SECRET_WIP", repo, include_all_jobs: true },
    }))
    assert.equal(bForensic.results.length, 1)

    // 6. Promoting job -> public makes it visible to jobB by default
    assert.equal(store.setKnowledgeScope(pubInner.id, "public"), true)
    const bAfterPromote = parseToolJson(await client.callTool({
      name: "knowledge_search",
      arguments: { query: "ALPHA_SECRET_WIP", repo },
    }))
    assert.equal(bAfterPromote.results.length, 1)
    assert.equal(bAfterPromote.results[0].scope, "public")

    // 7. deleteKnowledge cleans knowledge + knowledge_fts + knowledge_reads atomically
    assert.equal(store.deleteKnowledge([pubInner.id]), 1)
    assert.equal(store.searchKnowledge("ALPHA_SECRET_WIP", { repo, include_all_jobs: true }).length, 0, "no FTS5 ghost hits after delete")
    assert.equal(store.listKnowledgeReads(pubInner.id).length, 0, "knowledge_reads cleaned on delete")
  } finally {
    if (prevJob === undefined) delete process.env.WHL_JOB_ID; else process.env.WHL_JOB_ID = prevJob
    if (prevRun === undefined) delete process.env.WHL_RUN_ID; else process.env.WHL_RUN_ID = prevRun
    if (prevTeam === undefined) delete process.env.WHL_TEAM; else process.env.WHL_TEAM = prevTeam
    await client.close().catch(() => {})
    await server.close().catch(() => {})
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})
