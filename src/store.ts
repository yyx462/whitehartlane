import { mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { JobType } from "./jobs.ts"
import type { Level } from "./models.ts"

export type TeamKind = "static" | "live"
export type RunMode = "readonly" | "worktree"

export type EffortLevel = "low" | "medium" | "high"

export type TeamRecord = {
  name: string; kind: TeamKind; description: string; agent: string; level?: Level
  effort?: EffortLevel; max_rounds?: number
  skills: string[]; roots: string[]; mode: RunMode; repo?: string
  session_id?: string; accepts_followup: boolean; spur_path?: string; command?: string[]; updated_at: number
  /** Parked by its card: `pr_review` on a disabled card is bypassed honestly instead of run. */
  disabled?: boolean
}

export type MessageRecord = {
  id: string; parent_id?: string; from_team?: string; to_team: string; repo: string; branch?: string
  mode: RunMode; goal: string; files: string[]; constraints: string[]; expected_output?: string
  hop_count: number; status: string; result_text?: string; result_branch?: string; run_id?: string
  created_at: number; updated_at: number
}

export type RunRecord = {
  id: string; kind: string; team: string; agent: string; cwd: string; worktree?: string
  session_id?: string; status: string; summary?: string; job_id: string; job_type: JobType; created_at: number; updated_at: number
}

export const KNOWLEDGE_SCOPES = ["job", "public"] as const
export type KnowledgeScope = (typeof KNOWLEDGE_SCOPES)[number]

export type KnowledgeRecord = {
  id: string; session_id?: string; repo: string; commit_sha?: string; topic: string
  files: string[]; body: string; job_id?: string; run_id?: string; author?: string; scope: KnowledgeScope; created_at: number
}

export type KnowledgeReadVia = "search" | "consult_cache" | "spur_inject"

export type KnowledgeReadRecord = {
  id: number; knowledge_id: string; reader_run_id?: string; reader_job_id?: string
  reader_team?: string; reader_session_id?: string; query?: string; via: KnowledgeReadVia; created_at: number
}

export type EventRecord = { id: number; run_id: string; kind: string; payload: unknown; created_at: number }

export function defaultDbPath(): string {
  if (process.env.WHL_DB) return process.env.WHL_DB
  const home = process.env.WHL_HOME || join(homedir(), ".local", "share", "whl")
  return join(home, "whl.db")
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback
  try { return JSON.parse(raw) as T } catch { return fallback }
}

const optStr = (v: unknown) => (v ? String(v) : undefined)
const toFtsQuery = (raw: string) =>
  raw.trim().split(/\s+/).map((t) => t.replace(/"/g, "")).filter(Boolean).map((t) => `"${t}"`).join(" AND ")

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS teams (
  name TEXT PRIMARY KEY, kind TEXT NOT NULL, description TEXT NOT NULL, agent TEXT NOT NULL, level TEXT,
  skills_json TEXT NOT NULL, roots_json TEXT NOT NULL, mode TEXT NOT NULL, repo TEXT, session_id TEXT,
  accepts_followup INTEGER NOT NULL DEFAULT 0, spur_path TEXT, command_json TEXT, updated_at INTEGER NOT NULL,
  disabled INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, parent_id TEXT, from_team TEXT, to_team TEXT NOT NULL, repo TEXT NOT NULL, branch TEXT,
  mode TEXT NOT NULL, goal TEXT NOT NULL, files_json TEXT NOT NULL, constraints_json TEXT NOT NULL,
  expected_output TEXT, hop_count INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL, result_text TEXT,
  result_branch TEXT, run_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, team TEXT NOT NULL, agent TEXT NOT NULL, cwd TEXT NOT NULL,
  worktree TEXT, session_id TEXT, status TEXT NOT NULL, summary TEXT, job_id TEXT NOT NULL DEFAULT 'history',
  job_type TEXT NOT NULL DEFAULT 'history', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS knowledge (
  id TEXT PRIMARY KEY, session_id TEXT, repo TEXT NOT NULL, commit_sha TEXT, topic TEXT NOT NULL,
  files_json TEXT NOT NULL, body TEXT NOT NULL, job_id TEXT, run_id TEXT, author TEXT,
  scope TEXT NOT NULL DEFAULT 'public', created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS knowledge_reads (
  id INTEGER PRIMARY KEY AUTOINCREMENT, knowledge_id TEXT NOT NULL, reader_run_id TEXT, reader_job_id TEXT,
  reader_team TEXT, reader_session_id TEXT, query TEXT, via TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_knowledge_reads_kid ON knowledge_reads(knowledge_id);
CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(id UNINDEXED, topic, repo, body);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, kind TEXT NOT NULL, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL
);`

const rowToTeam = (r: Record<string, unknown>): TeamRecord => ({
  name: String(r.name), kind: r.kind as TeamKind, description: String(r.description), agent: String(r.agent),
  level: optStr(r.level) as Level | undefined,
  effort: optStr(r.effort) as EffortLevel | undefined,
  max_rounds: typeof r.max_rounds === "number" ? r.max_rounds : undefined,
  skills: parseJson<string[]>(r.skills_json, []), roots: parseJson<string[]>(r.roots_json, []),
  mode: (r.mode === "worktree" ? "worktree" : "readonly") as RunMode, repo: optStr(r.repo),
  session_id: optStr(r.session_id), accepts_followup: Number(r.accepts_followup) === 1,
  spur_path: optStr(r.spur_path), command: r.command_json ? parseJson<string[]>(r.command_json, []) : undefined,
  disabled: Number(r.disabled) === 1, updated_at: Number(r.updated_at),
})

const rowToMessage = (r: Record<string, unknown>): MessageRecord => ({
  id: String(r.id), parent_id: optStr(r.parent_id), from_team: optStr(r.from_team), to_team: String(r.to_team),
  repo: String(r.repo), branch: optStr(r.branch), mode: (r.mode === "worktree" ? "worktree" : "readonly") as RunMode,
  goal: String(r.goal), files: parseJson<string[]>(r.files_json, []), constraints: parseJson<string[]>(r.constraints_json, []),
  expected_output: optStr(r.expected_output), hop_count: Number(r.hop_count), status: String(r.status),
  result_text: optStr(r.result_text), result_branch: optStr(r.result_branch), run_id: optStr(r.run_id),
  created_at: Number(r.created_at), updated_at: Number(r.updated_at),
})

const rowToRun = (r: Record<string, unknown>): RunRecord => ({
  id: String(r.id), kind: String(r.kind), team: String(r.team), agent: String(r.agent), cwd: String(r.cwd),
  worktree: optStr(r.worktree), session_id: optStr(r.session_id), status: String(r.status),
  summary: optStr(r.summary), job_id: optStr(r.job_id) ?? "history", job_type: (optStr(r.job_type) ?? "history") as JobType,
  created_at: Number(r.created_at), updated_at: Number(r.updated_at),
})

const rowToKnowledge = (r: Record<string, unknown>): KnowledgeRecord => ({
  id: String(r.id), session_id: optStr(r.session_id), repo: String(r.repo), commit_sha: optStr(r.commit_sha),
  topic: String(r.topic), files: parseJson<string[]>(r.files_json, []), body: String(r.body),
  job_id: optStr(r.job_id), run_id: optStr(r.run_id), author: optStr(r.author),
  scope: (r.scope === "job" ? "job" : "public") as KnowledgeScope, created_at: Number(r.created_at),
})

const rowToKnowledgeRead = (r: Record<string, unknown>): KnowledgeReadRecord => ({
  id: Number(r.id), knowledge_id: String(r.knowledge_id), reader_run_id: optStr(r.reader_run_id),
  reader_job_id: optStr(r.reader_job_id), reader_team: optStr(r.reader_team),
  reader_session_id: optStr(r.reader_session_id), query: optStr(r.query),
  via: String(r.via) as KnowledgeReadVia, created_at: Number(r.created_at),
})

function buildPatch(patch: Record<string, string | undefined>) {
  const sets = ["updated_at = ?"]
  const params: (string | number | null)[] = [Date.now()]
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined) { sets.push(`${k} = ?`); params.push(v) }
  }
  return { sets: sets.join(", "), params }
}

export function openStore(dbPath = defaultDbPath()) {
  if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;")
  db.exec(SCHEMA_SQL)
  const teamCols = new Set((db.prepare("PRAGMA table_info(teams)").all() as Array<{ name: string }>).map((c) => c.name))
  for (const [col, def] of [["level", "TEXT"], ["effort", "TEXT"], ["max_rounds", "INTEGER"], ["disabled", "INTEGER NOT NULL DEFAULT 0"]] as const) {
    if (!teamCols.has(col)) db.exec(`ALTER TABLE teams ADD COLUMN ${col} ${def}`)
  }
  // Runs written before job_id/job_type existed group under "history"; every new run names its own job and type.
  const runCols = new Set((db.prepare("PRAGMA table_info(runs)").all() as Array<{ name: string }>).map((c) => c.name))
  if (!runCols.has("job_id")) db.exec("ALTER TABLE runs ADD COLUMN job_id TEXT NOT NULL DEFAULT 'history'")
  if (!runCols.has("job_type")) db.exec("ALTER TABLE runs ADD COLUMN job_type TEXT NOT NULL DEFAULT 'history'")
  const kCols = new Set((db.prepare("PRAGMA table_info(knowledge)").all() as Array<{ name: string }>).map((c) => c.name))
  for (const [col, def] of [["job_id", "TEXT"], ["run_id", "TEXT"], ["author", "TEXT"], ["scope", "TEXT NOT NULL DEFAULT 'public'"]] as const) {
    if (!kCols.has(col)) db.exec(`ALTER TABLE knowledge ADD COLUMN ${col} ${def}`)
  }

  return {
    dbPath,
    upsertTeam(team: Omit<TeamRecord, "updated_at"> & { updated_at?: number }) {
      const ts = team.updated_at ?? Date.now()
      db.prepare(`
        INSERT INTO teams (name, kind, description, agent, level, effort, max_rounds, skills_json, roots_json, mode, repo, session_id, accepts_followup, spur_path, command_json, disabled, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET
          kind=excluded.kind, description=excluded.description, agent=excluded.agent, level=excluded.level,
          effort=excluded.effort, max_rounds=excluded.max_rounds,
          skills_json=excluded.skills_json, roots_json=excluded.roots_json, mode=excluded.mode, repo=excluded.repo,
          session_id=excluded.session_id, accepts_followup=excluded.accepts_followup, spur_path=excluded.spur_path,
          command_json=excluded.command_json, disabled=excluded.disabled, updated_at=excluded.updated_at
      `).run(
        team.name, team.kind, team.description, team.agent, team.level ?? null,
        team.effort ?? null, team.max_rounds ?? null,
        JSON.stringify(team.skills), JSON.stringify(team.roots), team.mode,
        team.repo ?? null, team.session_id ?? null, team.accepts_followup ? 1 : 0,
        team.spur_path ?? null, team.command ? JSON.stringify(team.command) : null, team.disabled ? 1 : 0, ts,
      )
    },
    getTeam(name: string): TeamRecord | null {
      const row = db.prepare("SELECT * FROM teams WHERE name = ?").get(name) as Record<string, unknown> | undefined
      return row ? rowToTeam(row) : null
    },
    listTeams(filter?: { kind?: TeamKind; repo?: string }): TeamRecord[] {
      const clauses: string[] = []
      const params: string[] = []
      if (filter?.kind) { clauses.push("kind = ?"); params.push(filter.kind) }
      if (filter?.repo) { clauses.push("repo = ?"); params.push(filter.repo) }
      const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""
      return (db.prepare(`SELECT * FROM teams ${where} ORDER BY kind ASC, name ASC`).all(...params) as Record<string, unknown>[]).map(rowToTeam)
    },
    pruneStaleLiveTeams(maxAgeMs: number, now = Date.now()): number {
      return Number(db.prepare("DELETE FROM teams WHERE kind = 'live' AND updated_at < ?").run(now - maxAgeMs).changes)
    },
    enqueueMessage(msg: Omit<MessageRecord, "created_at" | "updated_at"> & { created_at?: number; updated_at?: number }) {
      const now = msg.created_at ?? Date.now()
      db.prepare(`
        INSERT INTO messages (id, parent_id, from_team, to_team, repo, branch, mode, goal, files_json, constraints_json, expected_output, hop_count, status, result_text, result_branch, run_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        msg.id, msg.parent_id ?? null, msg.from_team ?? null, msg.to_team, msg.repo, msg.branch ?? null,
        msg.mode, msg.goal, JSON.stringify(msg.files), JSON.stringify(msg.constraints),
        msg.expected_output ?? null, msg.hop_count, msg.status,
        msg.result_text ?? null, msg.result_branch ?? null, msg.run_id ?? null, now, msg.updated_at ?? now,
      )
    },
    updateMessage(id: string, patch: Partial<Pick<MessageRecord, "status" | "result_text" | "result_branch" | "run_id">>) {
      const { sets, params } = buildPatch(patch)
      db.prepare(`UPDATE messages SET ${sets} WHERE id = ?`).run(...params, id)
    },
    getMessage(id: string): MessageRecord | null {
      const row = db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as Record<string, unknown> | undefined
      return row ? rowToMessage(row) : null
    },
    listMessages(limit = 30): MessageRecord[] {
      return (db.prepare("SELECT * FROM messages ORDER BY created_at DESC LIMIT ?").all(limit) as Record<string, unknown>[]).map(rowToMessage)
    },
    createRun(run: Omit<RunRecord, "created_at" | "updated_at" | "job_id" | "job_type"> & { job_id?: string; job_type?: JobType; created_at?: number; updated_at?: number }) {
      const now = run.created_at ?? Date.now()
      db.prepare(`
        INSERT INTO runs (id, kind, team, agent, cwd, worktree, session_id, status, summary, job_id, job_type, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(run.id, run.kind, run.team, run.agent, run.cwd, run.worktree ?? null, run.session_id ?? null, run.status, run.summary ?? null, run.job_id ?? run.id, run.job_type ?? "solo", now, run.updated_at ?? now)
    },
    updateRun(id: string, patch: Partial<Pick<RunRecord, "worktree" | "session_id" | "status" | "summary">>) {
      const { sets, params } = buildPatch(patch)
      db.prepare(`UPDATE runs SET ${sets} WHERE id = ?`).run(...params, id)
    },
    getRun(id: string): RunRecord | null {
      const row = db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as Record<string, unknown> | undefined
      return row ? rowToRun(row) : null
    },
    listRuns(limit = 30): RunRecord[] {
      return (db.prepare("SELECT * FROM runs ORDER BY created_at DESC LIMIT ?").all(limit) as Record<string, unknown>[]).map(rowToRun)
    },
    publishKnowledge(entry: Omit<KnowledgeRecord, "created_at" | "scope"> & { scope?: KnowledgeScope; created_at?: number; unlinked?: boolean }) {
      if (!entry.job_id && !entry.unlinked) throw new Error("job_id: whl refuses an unlinked note — pass job_id to group it under a job, or unlinked: true for a deliberate job-less note")
      const ts = entry.created_at ?? Date.now()
      db.exec("BEGIN")
      try {
        db.prepare(`
          INSERT INTO knowledge (id, session_id, repo, commit_sha, topic, files_json, body, job_id, run_id, author, scope, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(entry.id, entry.session_id ?? null, entry.repo, entry.commit_sha ?? null, entry.topic, JSON.stringify(entry.files), entry.body, entry.job_id ?? null, entry.run_id ?? null, entry.author ?? null, entry.scope ?? "public", ts)
        db.prepare("INSERT INTO knowledge_fts (id, topic, repo, body) VALUES (?, ?, ?, ?)").run(entry.id, entry.topic, entry.repo, entry.body)
        db.exec("COMMIT")
      } catch (err) { db.exec("ROLLBACK"); throw err }
    },
    setKnowledgeScope(id: string, scope: KnowledgeScope): boolean {
      return Number(db.prepare("UPDATE knowledge SET scope = ? WHERE id = ?").run(scope, id).changes) > 0
    },
    deleteKnowledge(ids: string[]): number {
      const clean = [...new Set(ids.filter(Boolean))]
      if (!clean.length) return 0
      db.exec("BEGIN")
      try {
        let deleted = 0
        for (const id of clean) {
          db.prepare("DELETE FROM knowledge_reads WHERE knowledge_id = ?").run(id)
          db.prepare("DELETE FROM knowledge_fts WHERE id = ?").run(id)
          deleted += Number(db.prepare("DELETE FROM knowledge WHERE id = ?").run(id).changes)
        }
        db.exec("COMMIT")
        return deleted
      } catch (err) { db.exec("ROLLBACK"); throw err }
    },
    searchKnowledge(query: string, opts?: { repo?: string; job_id?: string; caller_job_id?: string; include_all_jobs?: boolean; limit?: number }): KnowledgeRecord[] {
      const fts = toFtsQuery(query)
      const limit = opts?.limit ?? 10
      const p = fts ? "k." : ""
      const base = fts ? "SELECT k.* FROM knowledge_fts f JOIN knowledge k ON k.id = f.id" : "SELECT * FROM knowledge"
      const clauses: string[] = []
      const params: (string | number)[] = []
      if (fts) { clauses.push("knowledge_fts MATCH ?"); params.push(fts) }
      if (opts?.repo) { clauses.push(`${p}repo = ?`); params.push(opts.repo) }
      if (opts?.job_id) { clauses.push(`${p}job_id = ?`); params.push(opts.job_id) }
      else if (!opts?.include_all_jobs) {
        if (opts?.caller_job_id) { clauses.push(`(${p}scope = 'public' OR ${p}job_id = ?)`); params.push(opts.caller_job_id) }
        else clauses.push(`${p}scope = 'public'`)
      }
      const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : ""
      const order = fts ? " ORDER BY rank LIMIT ?" : " ORDER BY created_at DESC LIMIT ?"
      params.push(limit)
      return (db.prepare(`${base}${where}${order}`).all(...params) as Record<string, unknown>[]).map(rowToKnowledge)
    },
    recordKnowledgeReads(knowledgeIds: string[], reader: { run_id?: string; job_id?: string; team?: string; session_id?: string; query?: string; via: KnowledgeReadVia; created_at?: number }) {
      const ids = [...new Set(knowledgeIds.filter(Boolean))]
      if (!ids.length) return
      const ts = reader.created_at ?? Date.now()
      const stmt = db.prepare("INSERT INTO knowledge_reads (knowledge_id, reader_run_id, reader_job_id, reader_team, reader_session_id, query, via, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      db.exec("BEGIN")
      try {
        for (const kid of ids) stmt.run(kid, reader.run_id ?? null, reader.job_id ?? null, reader.team ?? null, reader.session_id ?? null, reader.query ?? null, reader.via, ts)
        db.exec("COMMIT")
      } catch (err) { db.exec("ROLLBACK"); throw err }
    },
    listKnowledgeReads(knowledgeId?: string): KnowledgeReadRecord[] {
      const rows = knowledgeId ? db.prepare("SELECT * FROM knowledge_reads WHERE knowledge_id = ? ORDER BY id ASC").all(knowledgeId) : db.prepare("SELECT * FROM knowledge_reads ORDER BY id ASC").all()
      return (rows as Record<string, unknown>[]).map(rowToKnowledgeRead)
    },
    appendEvent(runId: string, kind: string, payload: unknown) {
      db.prepare("INSERT INTO events (run_id, kind, payload_json, created_at) VALUES (?, ?, ?, ?)").run(runId, kind, JSON.stringify(payload ?? null), Date.now())
    },
    listEvents(runId: string): EventRecord[] {
      return (db.prepare("SELECT * FROM events WHERE run_id = ? ORDER BY id ASC").all(runId) as Record<string, unknown>[]).map((r) => ({
        id: Number(r.id), run_id: String(r.run_id), kind: String(r.kind), payload: parseJson<unknown>(r.payload_json, null), created_at: Number(r.created_at),
      }))
    },
    close() { db.close() },
  }
}

export type Store = ReturnType<typeof openStore>
