import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { openStore } from "../src/store.ts"

test("store round-trips teams, messages, runs, events, and FTS5 knowledge", () => {
  const store = openStore(":memory:")
  try {
    store.upsertTeam({
      name: "emil-ui",
      kind: "static",
      description: "UI polish team",
      agent: "claude",
      level: "thinking",
      skills: ["@emil-design-eng"],
      roots: ["~/.vista"],
      mode: "worktree",
      accepts_followup: false,
      updated_at: 1000,
    })
    store.upsertTeam({
      name: "pro-ch",
      kind: "live",
      description: "ClickHouse OOM expert",
      agent: "opencode",
      skills: [],
      roots: [],
      mode: "readonly",
      repo: "/repo/data",
      session_id: "ses_1",
      accepts_followup: true,
      updated_at: 500,
    })

    assert.equal(store.listTeams().length, 2)
    assert.equal(store.getTeam("emil-ui")?.skills[0], "@emil-design-eng")
    assert.equal(store.getTeam("emil-ui")?.level, "thinking")
    assert.equal(store.getTeam("pro-ch")?.level, undefined)
    assert.equal(store.pruneStaleLiveTeams(100, 1000), 1)
    assert.equal(store.listTeams({ kind: "live" }).length, 0)

    store.enqueueMessage({
      id: "m-1",
      to_team: "emil-ui",
      repo: "/repo/web",
      mode: "worktree",
      goal: "Fix modal jank",
      files: ["src/Modal.tsx"],
      constraints: ["no new deps"],
      hop_count: 1,
      status: "queued",
    })
    store.updateMessage("m-1", { status: "done", result_text: "Fixed", result_branch: "whl-r-1" })
    const msg = store.getMessage("m-1")
    assert.equal(msg?.status, "done")
    assert.equal(msg?.result_branch, "whl-r-1")

    store.createRun({
      id: "r-1",
      kind: "task",
      team: "emil-ui",
      agent: "claude",
      cwd: "/repo/web",
      status: "running",
    })
    store.appendEvent("r-1", "permission", { decision: "allow" })
    store.updateRun("r-1", { status: "done", summary: "ok" })
    assert.equal(store.getRun("r-1")?.status, "done")
    assert.equal(store.listEvents("r-1").length, 1)

    store.publishKnowledge({
      id: "k-1",
      session_id: "ses_1",
      repo: "/repo/data",
      commit_sha: "abc123",
      topic: "clickhouse-oom batch size",
      files: ["src/Modal.tsx"],
      body: "Use max_block_size=8192 to avoid OOM in export-worker.",
      unlinked: true,
    })
    // Punctuation like '-' and '/' must not crash FTS5 MATCH
    const hits = store.searchKnowledge("clickhouse-oom export-worker")
    assert.equal(hits.length, 1)
    assert.equal(hits[0].id, "k-1")
    const pathHits = store.searchKnowledge("src/Modal.tsx")
    assert.equal(pathHits.length, 0)
  } finally {
    store.close()
  }
})

test("runs.job_id/job_type migrate in as history for legacy rows; new runs default to their own id + solo, or take an explicit job", () => {
  const dir = mkdtempSync(join(tmpdir(), "whl-store-job-"))
  const dbPath = join(dir, "whl.db")
  // A Blackboard written before job_id/job_type existed: neither runs column, one legacy row, no teams.disabled.
  const legacy = new DatabaseSync(dbPath)
  legacy.exec(`CREATE TABLE runs (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, team TEXT NOT NULL, agent TEXT NOT NULL, cwd TEXT NOT NULL,
    worktree TEXT, session_id TEXT, status TEXT NOT NULL, summary TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  )`)
  legacy.exec(`CREATE TABLE teams (
    name TEXT PRIMARY KEY, kind TEXT NOT NULL, description TEXT NOT NULL, agent TEXT NOT NULL, level TEXT,
    skills_json TEXT NOT NULL, roots_json TEXT NOT NULL, mode TEXT NOT NULL, repo TEXT, session_id TEXT,
    accepts_followup INTEGER NOT NULL DEFAULT 0, spur_path TEXT, command_json TEXT, updated_at INTEGER NOT NULL
  )`)
  legacy.prepare("INSERT INTO runs (id, kind, team, agent, cwd, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run("r-legacy", "task", "dev", "opencode", "/repo/web", "done", 1, 1)
  legacy.prepare("INSERT INTO teams (name, kind, description, agent, skills_json, roots_json, mode, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run("old-card", "static", "shipped before disabled existed", "claude", "[]", "[]", "readonly", 1)
  legacy.close()
  try {
    const store = openStore(dbPath)
    try {
      assert.equal(store.getRun("r-legacy")?.job_id, "history", "a pre-migration row reads back as history")
      assert.equal(store.getRun("r-legacy")?.job_type, "history", "a pre-migration row is typed history, never solo")
      assert.equal(store.getTeam("old-card")?.disabled, false, "a card shipped before disabled existed is enabled")
      store.createRun({ id: "r-own", kind: "task", team: "dev", agent: "opencode", cwd: "/repo/web", status: "running" })
      assert.equal(store.getRun("r-own")?.job_id, "r-own", "a standalone run is its own job")
      assert.equal(store.getRun("r-own")?.job_type, "solo", "a run created without a type is a new solo job")
      store.createRun({ id: "r-grouped", kind: "task", team: "dev", agent: "opencode", cwd: "/repo/web", status: "running", job_id: "20261224-101112-fix-modal", job_type: "gantt" })
      assert.equal(store.getRun("r-grouped")?.job_id, "20261224-101112-fix-modal", "an explicit job_id is persisted")
      assert.equal(store.getRun("r-grouped")?.job_type, "gantt", "an explicit job_type is persisted")

      store.upsertTeam({ name: "off-card", kind: "static", description: "parked", agent: "claude", skills: [], roots: [], mode: "readonly", accepts_followup: false, disabled: true })
      assert.equal(store.getTeam("off-card")?.disabled, true)
      assert.deepEqual(store.listTeams({ kind: "static" }).filter((t) => t.disabled).map((t) => t.name), ["off-card"])
      store.upsertTeam({ name: "off-card", kind: "static", description: "back", agent: "claude", skills: [], roots: [], mode: "readonly", accepts_followup: false })
      assert.equal(store.getTeam("off-card")?.disabled, false, "re-syncing a card without disabled turns it back on")
    } finally { store.close() }

    // The columns are really on disk (acp-board reads the Blackboard directly), and reopening is a no-op.
    const disk = new DatabaseSync(dbPath)
    try {
      const runCols = (disk.prepare("PRAGMA table_info(runs)").all() as Array<{ name: string }>).map((c) => c.name)
      assert.ok(runCols.includes("job_id") && runCols.includes("job_type"), `runs columns missing on disk: ${runCols}`)
      assert.ok((disk.prepare("PRAGMA table_info(teams)").all() as Array<{ name: string }>).some((c) => c.name === "disabled"), "teams.disabled column missing on disk")
      assert.deepEqual({ ...(disk.prepare("SELECT job_id, job_type FROM runs WHERE id = ?").get("r-legacy") as object) }, { job_id: "history", job_type: "history" })
      assert.equal((disk.prepare("SELECT disabled FROM teams WHERE name = ?").get("old-card") as { disabled: number }).disabled, 0)
    } finally { disk.close() }
    const reopened = openStore(dbPath)
    try {
      assert.equal(reopened.listRuns().length, 3)
      assert.equal(reopened.getRun("r-grouped")?.job_type, "gantt")
    } finally { reopened.close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
