// The OS disk (zen 2): ~/.local/share/whitehartlane (AGENTIC_OS_HOME;
// a legacy ~/.local/share/agentic-os disk is honored — ADR 0011).
// sessions/<sid>/ holds the session record (with its host binding — a
// pointer, never a copy), events.jsonl (THE trace: append-only, one
// line per fact), and jobs/<jid>/{job.json,run/}. job.json is a
// projection of events; records are never deleted (zen 5: retired is a
// state, not rm).
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { execFileSync, spawnSync } from "node:child_process"
import { loadManifest } from "../doors/hooks.ts"
import { changedProgramPages, readProgramPages } from "../doors/project.ts"
import { allowGlobs, grantRoot, under } from "../core/permission.ts"
import { appendSpoolWake, spoolAlive } from "./wake-spool.ts"
import { forkLevy } from "./fork.ts"
import { backoffBase, backoffMs, retries, sleepSync } from "./backoff.ts"
import { opencodeSessionTitle } from "./transcripts.ts"
import { emitTrace } from "./trace.ts"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { createHash, randomBytes } from "node:crypto"

export type HostBinding = {
  tool: string
  session_id: string
  session_file?: string
}

export type Parent = "levy" | "orchestrator" | "first_mate" // first_mate: legacy wire value from before the levy rename
export type StoodUpBy = Parent | "standalone"
// orphaned: the orchestrator died without a graceful stop — the Job is
// parked in the ask-first continue queue, not finished (zen 5).
// paused: the orchestrator drained to its boundary and parked on
// purpose (ADR 5) — not a finish; continue resumes it.
export type JobState = "running" | "paused" | "orphaned" | "retired" | "aborted"

export type TranscriptPointer = {
  tool: string
  cwd: string
  since: string
  // The host session id, booked the moment the tool reports it — the
  // handle a Continue resumes (ADR 5). Absent when the tool never
  // reported one; continue then degrades to a briefed fresh worker.
  session_id?: string
}

// A fork's seed (zen 6): the host session a new pane's conversation
// starts from — a pointer, never a copy; the original is never written.
export type SeedPointer = {
  tool: string
  session_id: string
  since: string
}

// Spur identity (ADR 0009): the group a run belongs to. project is a
// minted pid (project.json in the program folder); spur_id is unique
// inside it; content_hash versions the staged program; branch/worktree
// are labels.
export type SpurIdentity = {
  project: string
  project_name: string
  spur_id: string
  content_hash: string
  source: string
  labels?: Record<string, string>
}

// ADR 0009: records on the OS disk written before the rename spell the
// identity block `dag` with a `dag_id` key — read both spellings,
// always answer the new one. Nothing old is rewritten; nothing new is
// written in the old spelling.
export function normalizeSpur(raw: unknown): SpurIdentity | null {
  if (!raw || typeof raw !== "object") return null
  const r = raw as Record<string, unknown>
  const spurId = typeof r.spur_id === "string" && r.spur_id ? r.spur_id : typeof r.dag_id === "string" && r.dag_id ? r.dag_id : null
  if (!spurId) return null
  return {
    project: String(r.project ?? ""),
    project_name: String(r.project_name ?? ""),
    spur_id: spurId,
    content_hash: String(r.content_hash ?? ""),
    source: String(r.source ?? ""),
    ...(r.labels && typeof r.labels === "object" ? { labels: r.labels as Record<string, string> } : {}),
  }
}

export type PaneRecord = {
  label: string
  pane?: string
  unit?: string
  parent?: Parent
  transcript?: TranscriptPointer
  seed?: SeedPointer
  born: string
  died?: string
}

export type Receipt = {
  panesRemaining: number
  panesTotal: number
  unitsDone: number
  unitsFailed: number
  status: string
  report?: string
  finished: string
}

export type JobRecord = {
  id: string
  sid: string
  stoodUpBy: StoodUpBy
  workflow: string
  task: string
  dir: string
  pid?: number
  // The door this orchestrator was born from. A later merge does not
  // enter the process; Refresh is how a person loads the new one.
  door?: { rev: string; started: string }
  // Issue #123 — the lease: leadership over a Job is a written,
  // expiring claim in job.json, not whoever happens to be running.
  // The orchestrator acquires at open (epoch bumps on every claim) and
  // renews on its engine beat; expiry is STICKY — death needs no
  // message, absence of renewal is the signal. Absent on pre-lease
  // jobs (back-compat).
  lease?: { holder: string; epoch: number; renewed: string; expires: string }
  repo?: string
  worktree?: string
  spur?: SpurIdentity
  provenance?: {
    model?: string
    worker_kind?: string
    door_commit?: string
    repo_head?: string
    inputs?: Record<string, string>
  }
  state: JobState
  created: string
  finished?: string
  panes: PaneRecord[]
  relaunches?: number
  continues?: number
  orphan?: { reason: string; panesRemaining: number; at: string }
  pause?: { reason: string; panesRemaining: number; at: string }
  receipt?: Receipt
  abort?: { reason: string; panesRemaining: number; finished: string }
  spawner?: SpawnerPointer
  woke?: { at: string; message: string; delivery?: WakeDelivery; to?: string; rungs?: WakeRung[] }
  promoted?: { at: string; note: string }
  // ADR 0006 §3 — a fork delivered the booked wake into a reborn levy
  // pane; the wake is consumed, not re-delivered.
  consumed?: { at: string; via: "fork"; label: string; pane?: string }
}

// ADR 0006: the levy — the main agent that stood the Job up, booked at spawn.
// `since` is the checkpoint — a point in the FM's own transcript, never
// a copy. A whl fork reborn points back here and nowhere else. `pane`
// is the spawn-time pane binding (HERDR_PANE_ID when the door runs
// inside herdr): the one delivery address the wake can check without
// any registry — booked at the exact moment session and pane are both
// known, immutable for this Job's life.
export type SpawnerPointer = {
  tool: string
  session_id: string
  since: string
  pane?: string
}

export type SessionRecord = {
  id: string
  created: string
  cwd: string
  repo?: string
  worktree?: string
  host?: HostBinding
  // The lineage key (ADR 0009 + the session-as-lineage ruling): a
  // session is the SPUR's whole life across runs. scope_root is the
  // commissioning worktree (paths scope the registry, they are not
  // identity); rel_source is the program dir relative to it — the only
  // path ever COMPARED, and only within one scope. Two worktree copies
  // of one program are two scopes, two sessions, never an error.
  spur_key?: { scope_root: string; spur_id: string; rel_source: string }
}

export type OsEvent = {
  ts: string
  actor: string
  kind: string
  sid?: string
  jid?: string
} & Record<string, unknown>

// the harness home's ONE resolution lives in core (the momentum-1007
// receipt, 2026-11-01): the permission ladder needed it too, and a
// second spelling drifted legacy on the exact disk it must guard.
// Imported for THIS module's own callers and re-exported so every
// existing import keeps working (an `export … from` alone does not
// bind the name locally — sessionsRoot calls it too).
import { homeRoot } from "../core/home.ts"
export { homeRoot }

export function shortId(prefix: string): string {
  return `${prefix}-${randomBytes(3).toString("hex")}`
}

export function sessionsRoot(): string {
  return join(homeRoot(), "sessions")
}

export function sessionDir(sid: string): string {
  return join(sessionsRoot(), sid)
}

export function eventsPath(sid: string): string {
  return join(sessionDir(sid), "events.jsonl")
}

export function jobDir(sid: string, jid: string): string {
  return join(sessionDir(sid), "jobs", jid)
}

export function jobRunDir(sid: string, jid: string): string {
  return join(jobDir(sid, jid), "run")
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
}

// -- sessions -----------------------------------------------------------------

export function openSession(input: {
  cwd: string
  repo?: string
  worktree?: string
  host?: HostBinding
}): SessionRecord {
  // Duplicate rule 1 is enforced at the write path, not just the find
  // path: re-opening an existing host conversation returns its session.
  // A second record for one conversation is a state the trace can only
  // resolve arbitrarily — fork C02 bound ses_x twice and
  // findSessionByHost answered in readdirSync order, so the pane.born
  // event landed in whichever duplicate listed first and the sender's
  // own read saw nothing (the gate's 4 refusals of #163).
  if (input.host) {
    const found = findSessionByHost(input.host.tool, input.host.session_id)
    if (found) return found
  }
  const rec: SessionRecord = {
    id: shortId(input.host ? "s" : "auto"),
    created: new Date().toISOString(),
    cwd: input.cwd,
    repo: input.repo,
    worktree: input.worktree,
    host: input.host,
  }
  mkdirSync(sessionDir(rec.id), { recursive: true })
  writeJson(join(sessionDir(rec.id), "session.json"), rec)
  return rec
}

export function saveSession(session: SessionRecord): void {
  writeJson(join(sessionDir(session.id), "session.json"), session)
}

// The lineage lookup: one (scope_root, spur_id) pair answers at most
// one session — that pair IS the Airflow-style uniqueness key, and the
// collision question (same key, different rel_source) is the caller's
// to refuse, never this finder's to merge.
export function findSessionBySpur(scopeRoot: string, spurId: string): SessionRecord | null {
  for (const s of listSessions()) {
    if (s.spur_key && s.spur_key.scope_root === scopeRoot && s.spur_key.spur_id === spurId) return s
  }
  return null
}

export function stampSpurKey(session: SessionRecord, key: { scope_root: string; spur_id: string; rel_source: string }): SessionRecord {
  session.spur_key = key
  saveSession(session)
  return session
}

export function loadSession(sid: string): SessionRecord | null {
  const path = join(sessionDir(sid), "session.json")
  return existsSync(path) ? readJson<SessionRecord>(path) : null
}

export function listSessions(): SessionRecord[] {
  if (!existsSync(sessionsRoot())) return []
  return readdirSync(sessionsRoot())
    .filter((sid) => existsSync(join(sessionsRoot(), sid, "session.json")))
    .map((sid) => readJson<SessionRecord>(join(sessionsRoot(), sid, "session.json")))
}

// Duplicate rule 1: one OS session per host conversation. Find-or-create
// keyed on (tool, host session id) — a host chat resumed or restarted
// reuses its OS session; a new chat gets a new one.
export function findSessionByHost(tool: string, sessionId: string): SessionRecord | null {
  // Disks written before duplicate rule 1 was enforced at the write
  // path may still hold several sessions for one conversation; resolve
  // them deterministically — the oldest binding is the original session,
  // never whichever directory entry happens to list first.
  return (
    listSessions()
      .filter((s) => s.host?.tool === tool && s.host.session_id === sessionId)
      .sort((a, b) => (a.created < b.created ? -1 : a.created > b.created ? 1 : 0))[0] ?? null
  )
}

export function findOrOpenSession(input: {
  cwd: string
  repo?: string
  worktree?: string
  host?: HostBinding
}): { session: SessionRecord; created: boolean } {
  if (input.host) {
    const found = findSessionByHost(input.host.tool, input.host.session_id)
    if (found) return { session: found, created: false }
  }
  return { session: openSession(input), created: true }
}

// -- events (the trace) --------------------------------------------------------

export function appendEvent(sid: string, event: Omit<OsEvent, "ts" | "sid"> & { ts?: string }): OsEvent {
  const { ts, ...rest } = event
  const full: OsEvent = { ts: ts ?? new Date().toISOString(), sid, ...rest }
  mkdirSync(sessionDir(sid), { recursive: true })
  appendFileSync(eventsPath(sid), `${JSON.stringify(full)}\n`)
  // the same fact, in the queryable shape: fixed-column TSV, routed by
  // scope (job file for run detail, session file for lineage). The
  // JSONL above stays the orchestrator's internal fold input; this
  // surface is what readers sort/join/display. Best-effort by contract.
  emitTrace(sid, full as unknown as Record<string, unknown>)
  return full
}

// A torn tail line (crash mid-append) is skipped, never thrown: the
// trace is append-only, and since the unit ledger fold (OPTIMUM §8)
// readState rides this reader on the orchestrator's every cycle — one
// partial line must not brick a live run's state read.
export function readEvents(sid: string): OsEvent[] {
  if (!existsSync(eventsPath(sid))) return []
  const events: OsEvent[] = []
  for (const line of readFileSync(eventsPath(sid), "utf8").split("\n")) {
    if (!line.trim()) continue
    try {
      events.push(JSON.parse(line) as OsEvent)
    } catch {
      /* torn tail — the next append completes or overwrites it */
    }
  }
  return events
}

export function readAllEvents(): { sid: string; events: OsEvent[] }[] {
  return listSessions().map((s) => ({ sid: s.id, events: readEvents(s.id) }))
}

// -- jobs (records are projections of events) -----------------------------------

// Provenance (the f313a23c lesson): two runs of one program carried the
// same content_hash while doing different work, because the program
// text only POINTS at its inputs. A run is only reproducible — and a
// skip only safe — when the trace names which whl, which model, and
// which repo HEAD executed it.
export type Provenance = {
  model?: string
  worker_kind?: string
  door_commit?: string
  repo_head?: string
  inputs?: Record<string, string>
}

export function createJob(input: {
  sid: string
  stoodUpBy: StoodUpBy
  workflow: string
  task: string
  dir?: string
  runDir?: boolean
  pid?: number
  repo?: string
  worktree?: string
  spur?: SpurIdentity
  spawner?: SpawnerPointer
  provenance?: Provenance
}): JobRecord {
  const id = shortId("j")
  const job: JobRecord = {
    id,
    sid: input.sid,
    stoodUpBy: input.stoodUpBy,
    workflow: input.workflow,
    task: input.task,
    dir: input.dir ?? (input.runDir ? jobRunDir(input.sid, id) : ""),
    pid: input.pid,
    repo: input.repo,
    worktree: input.worktree,
    spur: input.spur,
    spawner: input.spawner,
    provenance: input.provenance,
    state: "running",
    created: new Date().toISOString(),
    panes: [],
  }
  appendEvent(input.sid, {
    actor: input.stoodUpBy,
    kind: "job.born",
    jid: job.id,
    dir: job.dir,
    task: job.task,
    ...(job.spur ? { spur: job.spur } : {}),
    ...(input.provenance ? { provenance: input.provenance } : {}),
  })
  writeJson(join(jobDir(input.sid, job.id), "job.json"), job)
  return job
}

export function loadJob(sid: string, jid: string): JobRecord | null {
  const path = join(jobDir(sid, jid), "job.json")
  return existsSync(path) ? readJson<JobRecord>(path) : null
}

export function saveJob(job: JobRecord): void {
  writeJson(join(jobDir(job.sid, job.id), "job.json"), job)
}

export function attachPane(
  job: JobRecord,
  pane: { label: string; pane?: string; unit?: string; parent?: Parent; transcript?: TranscriptPointer; seed?: SeedPointer },
): JobRecord {
  if (!job.panes.some((p) => p.label === pane.label)) {
    const born = new Date().toISOString()
    job.panes.push({ born, ...pane })
    saveJob(job)
    // the BEFORE half of the bracket (the 23:41:57 lesson): a pane is
    // booked before the side effect runs, so a death mid-stage leaves
    // "started, never finished" — the trace points at the death spot.
    // In the TSV trace this line is what unit.finished computes its
    // dur_ms against.
    if (pane.unit) {
      appendEvent(job.sid, { actor: "orchestrator", kind: "stage.started", jid: job.id, stage: pane.unit, obj: pane.label, task: job.task })
    }
    appendEvent(job.sid, {
      actor: "orchestrator",
      kind: "pane.born",
      jid: job.id,
      label: pane.label,
      pane: pane.pane,
      unit: pane.unit,
      parent: pane.parent,
      transcript: pane.transcript,
      seed: pane.seed,
    })
  }
  return job
}

// `actor` names who closed the pane, for the trace. The driver is the
// one writer that books a death it OBSERVED at the node — it passes why.
export function killPane(job: JobRecord, label: string, actor: string = "orchestrator", why?: string): JobRecord {
  const pane = job.panes.find((p) => p.label === label)
  if (pane && !pane.died) {
    pane.died = new Date().toISOString()
    saveJob(job)
    appendEvent(job.sid, { actor, kind: "pane.died", jid: job.id, label, ...(why ? { why } : {}) })
  }
  return job
}

// The driver found a pane ALIVE that the record had booked dead (an abort
// that booked from intent): the record says what the node said.
export function revivePane(job: JobRecord, label: string, actor: string, why: string): JobRecord {
  const pane = job.panes.find((p) => p.label === label)
  if (pane && pane.died !== undefined) {
    pane.died = undefined
    saveJob(job)
    appendEvent(job.sid, { actor, kind: "pane.alive", jid: job.id, label, why })
  }
  return job
}

// ADR 0006 + 0008 — the end-of-job wake: exactly one message to the
// levy that stood the Job up ("spur for task X done — report at …").
// Layered delivery: wake.json on the job dir (durable), one job.woke
// trace event, `woke` on the record as the once-guard, then the
// ladder, best-first: (1) the PARENT PANE — the pane booked on the
// spawner record at handover (HERDR_PANE_ID at spawn, or --pane),
// prompted in-band when live and titled like the session; (2) the
// FORK — the parent is dead, so the wake rebirths the session into a
// fresh pane (AGENTIC_OS_FORK_WAKE=0 disarms); (3) the spool —
// config-off plugin territory (AGENTIC_OS_SPOOL_WAKE=1 arms), reached
// only when the fork could not; (4) the machine's notify CLI doorbell
// (best-effort; AGENTIC_OS_NOTIFY=0 or absence disables); the durable
// record waits ("queued") for `whl fork`. No spawner -> no wake (the
// Job is unattended, nothing to tell). The 2026-10-13 simplification
// removed the worker-pane scan and the manual registry rungs — the
// spawn-time parent pane does their one job with a better source of
// truth; the registry survives only as audit bookkeeping.
export type WakeDelivery = "pane" | "fork" | "inband" | "doorbell" | "queued"

// One rung attempt, recorded however it went — taken, refused, or
// skipped and why. A doorbell wake must never again be a mystery: the
// 2026-10-12 p10 batch fell to rung 5 with no record of why rungs 1-4
// refused (the missing registration, the fork's why, the absent
// heartbeat were all invisible after the fact).
export type WakeRung = { rung: string; ok: boolean; why?: string }

export type WakePort = {
  // prompt a live pane (herdr agent prompt <label>); false = not live
  promptPane?: (label: string, message: string) => boolean
  // what lives in a pane right now (herdr agent list): alive, and the
  // terminal title — the identity guard for the spawn-time parent pane
  paneInfo?: (pane: string) => { alive: boolean; title?: string } | null
  // the wake-time rebirth (rung 2) — armed by the caller or the default
  forkLevy?: (job: JobRecord, wake: { message: string }) => { ok: boolean; label?: string; pane?: string; why?: string }
  // the doorbell fallback (notify CLI)
  notify?: (message: string) => void
}

// The parent pane's identity guard (the spawn-time rung): herdr cannot
// name the session a pane hosts, but the host tool syncs the session's
// title into the pane's terminal title (opencode: "OC | <title>"). A
// live pane whose title still matches the spawner session's current
// title is the same conversation; a mismatch is a recycled pane —
// prompt it and the wake lands in a stranger's chat. null = cannot
// judge (either title unknown): the prompt itself is then the oracle.
// Terminal titles truncate with a trailing ellipsis — a truncated
// prefix is still a match.
export function paneTitlesSession(paneTitle: string | undefined, sessionTitle: string | null): boolean | null {
  if (!paneTitle || !sessionTitle) return null
  const stripped = paneTitle.replace(/^[^|]+\|\s*/, "")
  if (stripped.endsWith("…") || stripped.endsWith("...")) {
    return sessionTitle.startsWith(stripped.replace(/(\u2026|\.\.\.)$/, ""))
  }
  return stripped === sessionTitle
}

// the fork rung is armed in production, disarmed under node:test
// (herdr side effects in unit tests are never wanted) and by an
// explicit escape hatch for herdr-less hosts
function forkArmed(): boolean {
  return process.env.AGENTIC_OS_FORK_WAKE !== "0" && !process.env.NODE_TEST_CONTEXT
}

// The spool rung arms itself when the plugin is installed (the
// symlink IS the contract — 2026-10-17: the plugin ships on the
// opencode v2 API and one verb installs it); the heartbeat freshness
// check inside the rung stays the real trust. AGENTIC_OS_SPOOL_WAKE=0
// disarms, =1 forces (tests, or verifying before an opencode restart);
// test contexts default off so unit runs never touch a real install.
function spoolArmed(): boolean {
  if (process.env.AGENTIC_OS_SPOOL_WAKE === "0") return false
  if (process.env.AGENTIC_OS_SPOOL_WAKE === "1") return true
  if (process.env.NODE_TEST_CONTEXT) return false
  return existsSync(join(homedir(), ".config", "opencode", "plugins", "agentic-wake.js"))
}

function spoolDisarmedWhy(): string {
  if (process.env.AGENTIC_OS_SPOOL_WAKE === "0") return "disarmed by AGENTIC_OS_SPOOL_WAKE=0"
  if (process.env.NODE_TEST_CONTEXT) return "off in test context — AGENTIC_OS_SPOOL_WAKE=1 arms it"
  return "plugin not installed — run: whl plugin install (then restart opencode)"
}

export function wakeFirstMate(
  job: JobRecord,
  outcome: string,
  report: string | null,
  port: WakePort = {},
): JobRecord {
  if (!job.spawner || job.woke) return job
  const at = new Date().toISOString()
  const where = report ?? join(job.dir, "report.json")
  const message = `spur for task "${job.task}" ${outcome} — check ${where}`
  const wake = {
    to: job.spawner,
    jid: job.id,
    task: job.task,
    outcome,
    message,
    report: where,
    at,
  }
  try {
    mkdirSync(job.dir, { recursive: true })
    writeFileSync(join(job.dir, "wake.json"), JSON.stringify(wake, null, 2) + "\n")
  } catch {
    /* the trace event below still books the wake */
  }
  // ADR 0007 stage 3 — a rail or wait spawner is a process, not a
  // conversation: no pane holds it and no doorbell serves it. The
  // durable wake.json IS the receipt the commissioning process watches;
  // delivery stays "queued".
  const railSpawner = job.spawner.tool === "rail" || job.spawner.tool === "wait"
  // the rung trace: every attempt — taken, refused, skipped — lands on
  // the woke record, the session trail, and the job's orchestrator.log,
  // so a doorbell wake explains itself after the fact
  const rungs: WakeRung[] = []
  const step = (rung: string, ok: boolean, why?: string) => {
    rungs.push({ rung, ok, ...(why ? { why } : {}) })
    appendEvent(job.sid, { actor: "rail", kind: "wake.rung", jid: job.id, rung, ok, ...(why ? { why } : {}) })
    try {
      mkdirSync(job.dir, { recursive: true })
      appendFileSync(join(job.dir, "orchestrator.log"), `${new Date().toISOString()} wake rung ${rung} ${ok ? "ok" : "no"}${why ? ` — ${why}` : ""}\n`)
    } catch {
      /* the trace event above still books the step */
    }
  }
  // delivery 1: in-band — a live pane of a running Job holds the
  // spawner's host session (spurs may nest; the wake goes to the
  // pointer regardless)
  let delivery: WakeDelivery = "queued"
  let to: string | undefined
  const promptPane = railSpawner
    ? undefined
    :
    port.promptPane ??
    ((label, text) => {
      try {
        return spawnSync("herdr", ["agent", "prompt", label, text], { timeout: 30_000 }).status === 0
      } catch {
        return false
      }
    })
  const prompt = (label: string): boolean => (promptPane ? promptPane(label, `[wake] ${message}`) : false)
  if (railSpawner) {
    step("in-band", false, "rail spawner — in-band rungs skipped; wake.json is the receipt")
    // #201 row 7: a queued wake was unbounded and unannounced — nobody
    // polls a rail spawner's receipt by default, so the wake could sit
    // forever with no trace of its waiting. The event names it and its
    // age is auditable (`whl audit` reports rail-queued wakes).
    appendEvent(job.sid, {
      actor: "rail",
      kind: "wake.queued",
      jid: job.id,
      to: `rail:${job.spawner.session_id}`,
      message: outcome,
      at,
      note: "durably queued — the receipt waits at wake.json until the rail spawner polls",
    })
  }
  // rungs 1-4 live in one chain: spool, parent pane, rebirth, doorbell.
  // (2026-10-17 reorder: the spool outranks the pane rungs — a fresh
  // heartbeat is the levy's own process saying "I am listening", so a
  // listening conversation never pays for a pane prompt or a rebirth
  // tab. 2026-10-13 simplification kept: the worker-pane scan and the
  // manual registry rungs are gone — the spawn-time parent pane does
  // their one job with a better source of truth.)
  if (delivery === "queued" && !railSpawner) {
    // rung 1 — the spool: in-band, zero panes. The agentic-wake plugin
    // (riding the levy's own opencode process) drains the row into the
    // conversation; a fresh heartbeat is the proof it listens.
    if (!spoolArmed()) {
      step("spool", false, spoolDisarmedWhy())
    } else if (job.spawner.tool !== "opencode") {
      step("spool", false, `opencode-only rung; this spawner is ${job.spawner.tool}`)
    } else if (!spoolAlive(job.spawner.session_id)) {
      step("spool", false, `no fresh heartbeat for session ${job.spawner.session_id} (alive.json stale or absent)`)
    } else if (appendSpoolWake({ at, to: job.spawner.session_id, jid: job.id, text: message })) {
      delivery = "inband"
      to = job.spawner.session_id
      step("spool", true, "row queued in-band; the plugin drains it into the conversation")
    } else {
      step("spool", false, "queue append failed (fs error)")
    }
    if (delivery === "queued") {
    let paneTook = false
    // rung 2 — the parent pane (booked at spawn): the levy handed the
    // spur over from INSIDE a herdr pane, and the door booked that pane
    // on the spawner record (--pane or HERDR_PANE_ID) — the strongest
    // address the wake holds, no registry involved. herdr cannot name
    // the session a pane hosts, so the terminal title is the identity
    // guard: the host tool syncs the session's title into the pane's
    // terminal ("OC | <title>"); a live pane that stopped matching is a
    // recycled pane, not the levy — fall through, never misdeliver.
    const paneInfo = port.paneInfo ??
      ((pane) => {
        try {
          const out = spawnSync("herdr", ["agent", "list"], { timeout: 10_000, encoding: "utf8" })
          const agents = (JSON.parse(out.stdout)?.result?.agents ?? []) as { pane_id?: string; terminal_title?: string }[]
          const hit = agents.find((a) => a.pane_id === pane)
          return hit ? { alive: true, title: hit.terminal_title } : { alive: false }
        } catch {
          return null // herdr unreachable — the prompt itself is the oracle
        }
      })
    const parentPane = job.spawner.pane
    if (!parentPane) {
      step("parent-pane", false, "no parent pane booked at spawn — whl run ran outside herdr, or pre-dates pane capture")
    } else {
      const info = paneInfo(parentPane)
      const sessionTitle = job.spawner.tool === "opencode" ? opencodeSessionTitle(job.spawner.session_id) : null
      const titled = paneTitlesSession(info?.title, sessionTitle)
      if (info && !info.alive) {
        step("parent-pane", false, `parent pane ${parentPane} (booked at spawn) is not alive`)
      } else if (titled === false) {
        step(
          "parent-pane",
          false,
          `parent pane ${parentPane} is alive but no longer hosts this session (terminal ${JSON.stringify(info?.title)} vs session ${JSON.stringify(sessionTitle)}) — a recycled pane, not the levy`,
        )
      } else if (prompt(parentPane)) {
        delivery = "pane"
        to = parentPane
        paneTook = true
        step("parent-pane", true, `prompted parent pane ${parentPane} (booked at spawn)${titled === true ? " — terminal title matches the session" : ""}`)
      } else {
        step("parent-pane", false, `parent pane ${parentPane} is alive but did not take the prompt`)
      }
    }
    // rung 3 — the fork: the parent pane is dead, not booked, or
    // recycled (ADR 0008). The wake rebirths the levy into a fresh
    // pane — session resumed from the checkpoint, wake as the first
    // prompt. Last resort among the rungs: it is the only one that
    // opens anything. An injected port always runs (tests); the
    // default is armed in production only — disarmed under node:test
    // and by AGENTIC_OS_FORK_WAKE=0 (herdr-less hosts).
    if (!paneTook && (port.forkLevy ?? forkArmed())) {
      // the brownout guard's wake half (ADR 0010): a refused fork is
      // not final — herdr may be brown at exactly this moment. Knock
      // again with growing pauses; every retry lands in the rung
      // trace. AGENTIC_OS_FORK_TRIES / _BACKOFF_MS tune it (tests
      // inject their own scale; a single attempt never pauses).
      const forkFn = port.forkLevy ?? ((j: JobRecord, w: { message: string }) => forkLevy(j, w))
      const tries = retries("AGENTIC_OS_FORK_TRIES", 3)
      const baseMs = backoffBase("AGENTIC_OS_FORK_BACKOFF_MS", 5_000)
      let forked = forkFn(job, { message })
      for (let attempt = 1; attempt < tries && !forked.ok; attempt++) {
        const pause = backoffMs(baseMs, attempt)
        step("fork", false, `refused: ${forked.why ?? "no reason"} — brownout retry ${attempt}/${tries - 1} in ${pause}ms`)
        sleepSync(pause)
        forked = forkFn(job, { message })
      }
      if (forked.ok) {
        delivery = "fork"
        to = forked.label
        step("fork", true, `rebirthed the levy at pane ${forked.pane ?? "?"} (${forked.label})`)
        job.consumed = { at: new Date().toISOString(), via: "fork", label: forked.label, pane: forked.pane }
        appendEvent(job.sid, {
          actor: "rail",
          kind: "wake.consumed",
          jid: job.id,
          via: "fork",
          label: forked.label,
        })
      } else {
        step("fork", false, `fork refused: ${forked.why}`)
      }
    } else if (!paneTook) {
      step(
        "fork",
        false,
        process.env.AGENTIC_OS_FORK_WAKE === "0"
          ? "disarmed by AGENTIC_OS_FORK_WAKE=0"
          : "disarmed (test context — NODE_TEST_CONTEXT is set)",
      )
    }
    } // end rungs 2-3 (pane + fork) — skipped entirely when the spool took the wake
  }
  // rung 4 — the doorbell: the levy is a chat a person holds, or no
  // rung above could take the wake. A rail spawner skips it: machines
  // are not doorbelled.
  if (delivery !== "pane" && delivery !== "fork" && delivery !== "inband" && !railSpawner) {
    const notify =
      port.notify ??
      ((text) => {
        const cli = join(homedir(), ".local", "bin", "notify")
        if (process.env.AGENTIC_OS_NOTIFY !== "0" && existsSync(cli)) {
          try {
            spawnSync(cli, [text], { timeout: 5000, stdio: "ignore" })
          } catch {
            /* doorbell is best effort */
          }
        }
      })
    notify(message)
    delivery = "doorbell"
    const rang =
      port.notify !== undefined ||
      (process.env.AGENTIC_OS_NOTIFY !== "0" && existsSync(join(homedir(), ".local", "bin", "notify")))
    if (!rang) delivery = "queued"
    step(
      "doorbell",
      rang,
      rang
        ? "notify CLI rang (best effort — the human's phone, not the levy)"
        : "no notify CLI on this host (or AGENTIC_OS_NOTIFY=0) — the durable wake.json waits as queued",
    )
  }
  job.woke = { at, message, delivery, rungs, ...(to ? { to } : {}) }
  saveJob(job)
  appendEvent(job.sid, {
    actor: "rail",
    kind: "job.woke",
    jid: job.id,
    message,
    report: where,
    delivery,
    ...(to ? { to } : {}),
  })
  return job
}

// The panes that could hold a spawner's host session: live records of
// running Jobs (a finished Job retires its panes; a died record is
// not live). The waking Job itself never holds its own levy.
export function findLivePaneForSpawner(
  sessionId: string,
  exceptJid?: string,
): { label: string; jid: string } | null {
  for (const other of listJobs()) {
    if (other.id === exceptJid || other.state !== "running") continue
    for (const pane of other.panes) {
      if (pane.died === undefined && pane.transcript?.session_id === sessionId) {
        return { label: pane.label, jid: other.id }
      }
    }
  }
  return null
}

// Booked wait (ADR 0006): the host sessions that running Jobs name as
// their spawner. A pane whose booked session is in this set is idle
// for a reason — its child spur holds the ball — so the rails stand
// down their stall and nudge clocks while the child runs.
export function liveSpawnerSessionIds(): Set<string> {
  const ids = new Set<string>()
  for (const job of listJobs()) {
    if (job.state === "running" && job.spawner) ids.add(job.spawner.session_id)
  }
  return ids
}

export function finishJob(job: JobRecord, receipt: Omit<Receipt, "finished">): JobRecord {
  job.state = "retired"
  job.finished = new Date().toISOString()
  job.receipt = { ...receipt, finished: job.finished }
  saveJob(job)
  appendEvent(job.sid, { actor: "orchestrator", kind: "job.retired", jid: job.id, receipt: job.receipt })
  // issue #295 — retiring a run releases the project-config guards it
  // (or a crash before it) left pending
  releaseConfigsWithTrace(job, "orchestrator")
  // the wake names the true outcome — a failed job must not arrive
  // saying "done" (the spawner would read the all-clear and move on)
  wakeFirstMate(job, failedWakeWhy(job, receipt.status), job.receipt.report ?? null)
  return job
}

// #197's second half, #296's correction — the repair-ticket hint: a
// failed run's wake tells the commissioner the CHEAPEST next command
// when it can PROVE the program was edited. The proof is the staged
// pages photo (.whl-program, written at booking): the old whole-folder
// pile hash read run-dropped files as edits, and prescribed a verb no
// failed finish can follow — j-dd28ac (2026-11-18) dropped report.md
// into the program folder 2 minutes before a red gate, and the wake
// said `whl continue` 0.1s after the red, though continue refuses
// every retired job and finishJob books retired for ALL finishes. The
// photo names the moved pages; the prescription names verbs that
// accept a finished job: a re-levy runs the edited program (changed
// pages never fold — momentum-4), a regrade re-runs the grade hook on
// the same work. No photo (legacy) or no source → the plain honest
// "failed" (refusal beats silence).
export function failedWakeWhy(job: JobRecord, status: string): string {
  if (status !== "failed") return "done"
  let why = "failed"
  const src = job.spur?.source
  if (src && job.dir) {
    try {
      const moved = changedProgramPages(readProgramPages(job.dir), src)
      if (moved.length > 0) {
        why += ` — program changed since booking (${moved.join(", ")}): re-levy the same program folder (a fresh \`whl run\`) to run the edited pages; a grade-hook fix alone: \`whl regrade ${job.id}\``
      }
    } catch {
      // no staged photo (a legacy booking) or the source folder
      // vanished (a reaped worktree): the plain verdict is still honest
    }
  }
  return why
}

export function abortJob(
  job: JobRecord,
  reason: string,
  panesRemaining: number,
  actor: string = "sweep",
): JobRecord {
  job.state = "aborted"
  job.finished = new Date().toISOString()
  job.abort = { reason, panesRemaining, finished: job.finished }
  saveJob(job)
  appendEvent(job.sid, { actor, kind: "job.aborted", jid: job.id, reason, panesRemaining })
  releaseConfigsWithTrace(job, actor) // issue #295 — abort is terminal; guards release
  wakeFirstMate(job, `aborted (${reason})`, null)
  return job
}

// The fail button (test entry): mark a Job failed on demand and fire
// the wake ladder — a deterministic repro for the wake path that needs
// no real failing run. Never touches a running Job (abort owns live
// jobs); an already-woke Job re-fires only with again (the once-guard
// otherwise holds). A real report.json is never clobbered — one is
// minted only when none exists.
export function failJob(
  job: JobRecord,
  reason: string,
  opts: { again?: boolean; port?: WakePort } = {},
): JobRecord | null {
  if (job.state === "running") return null
  if (job.woke && !opts.again) return null
  const at = new Date().toISOString()
  job.state = "retired"
  job.finished = at
  let report = job.receipt?.report ?? join(job.dir, "report.json")
  if (!existsSync(report)) {
    report = join(job.dir, "report.json")
    try {
      mkdirSync(job.dir, { recursive: true })
      writeFileSync(
        report,
        JSON.stringify({ kind: "report", status: "failed", table: [{ unit: "fail-button", result: reason }], where: job.dir }, null, 2) + "\n",
      )
    } catch {
      /* the wake still fires; the outcome text carries the reason */
    }
  }
  const live = job.panes.filter((p) => p.died === undefined).length
  job.receipt = {
    panesRemaining: live,
    panesTotal: job.panes.length,
    unitsDone: Number.NaN,
    unitsFailed: Number.NaN,
    status: "failed",
    report,
    finished: at,
  }
  if (opts.again) job.woke = undefined
  saveJob(job)
  appendEvent(job.sid, { actor: "levy", kind: "job.fail-button", jid: job.id, reason, again: Boolean(opts.again) })
  releaseConfigsWithTrace(job, "levy") // issue #295 — the fail button is terminal too
  // the fail button is the deterministic repro for the wake path — its
  // wake must say what a REAL failure's would: the cheapest repair
  // when the program changed after booking (#197/#204), the plain
  // reason otherwise. The hint rides BOTH the wake.json and the trace.
  const hint = failedWakeWhy(job, "failed")
  const outcome = hint === "failed" ? `failed (fail-button: ${reason})` : `failed (fail-button: ${reason}) — ${hint.replace(/^failed — /, "")}`
  appendEvent(job.sid, { actor: "levy", kind: "wake.hint", jid: job.id, why: outcome })
  wakeFirstMate(job, outcome, report, opts.port)
  return job
}

// A dead orchestrator parks the Job in the ask-first queue: sweep
// detects (running + dead pid), the user decides (continue or abort).
// Graceful stops never orphan — pause drains on purpose, and the
// signal handler aborts on purpose.
// Issue #123 — lease lifecycle. LEASE_TTL is the renewal window, not a
// death sentence: the sweep's robust oracle is the holder pid; pure
// lease-expiry action stays opt-in (AGENTIC_OS_LEASE_ENFORCE=1) until
// beat density is proven across quiet fan-out waits. A wedged-but-alive
// orchestrator (pid alive, lease long expired) is the case the lease
// exists for — timers grant the right to suspect, the census decides.
export const LEASE_TTL_MS = 5 * 60_000

// A holder pid from the lease record — "orchestrator pid=123". No
// parseable pid means we cannot prove the holder dead, so it counts as
// alive (conservative: one writer per job, always).
export function leaseHolderPid(lease: { holder: string }): number | null {
  const m = lease.holder.match(/pid=(\d+)/)
  return m ? Number(m[1]) : null
}

// THE canonical liveness oracle (one decision, one site — the booking
// probe in run.ts imports this; r16 questions-3/tests-11: a hand-rolled
// try/catch reads EPERM as death and orphans a live orchestrator).
// Unparseable/missing pid counts ALIVE (conservative: one writer per
// job, always); EPERM counts ALIVE (a live process this uid may not
// signal); only a proven-gone pid is dead.
export function pidAlive(pid: number | null): boolean {
  if (pid === null || pid <= 0) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"
  }
}

// THE stale-booking oracle — the one answer to "is this running Job
// abandoned?", shared by the booking probe (run.ts) and the sweep
// (bin) (r17 principles-8/tests-2: the probe and the sweep answered
// it with two private rules). A running Job is stale iff its pid is
// PROVEN dead, or it has no pid and is older than the booking grace
// (the runner claims its pid within seconds of a live booking — a
// young pid-less record is a live intent, never an orphan).
// the booking grace aligns with the lease TTL (r20 momentum-11): a
// spawn beat on a cold machine can outlast a minute, and a record
// orphaned mid-spawn is resurrected by the runner's own stale save —
// the repo's existing answer to "how long until a live holder is
// suspect" is the honest bound
export const BOOKING_GRACE_MS = LEASE_TTL_MS
export function bookingStale(
  job: { state: string; pid?: number; created: string; lease?: { holder: string; epoch: number; renewed: string; expires: string } },
  nowMs: number,
  live = pidAlive,
): boolean {
  if (job.state !== "running") return false
  // THE LEASE RIDES THE SAME RECORD (gate-r21 momentum-41): the
  // double-continue residue leaves record.pid holding the lease's
  // LOSER while the lease crowns a live winner still beating the job —
  // reading the pid half alone orphans a live run, fires the mate wake
  // for a commission still running, and admits a successor booking
  // beside the leader. A lease whose holder is alive and not expired
  // is the repo's own answer that this Job is NOT abandoned.
  if (job.lease?.expires && live(leaseHolderPid(job.lease) ?? -1) && nowMs <= Date.parse(job.lease.expires) + LEASE_TTL_MS) {
    return false
  }
  if (job.pid !== undefined && job.pid !== null) return !live(job.pid)
  return nowMs - Date.parse(job.created) > BOOKING_GRACE_MS
}

// The door-side pre-check (the child's acquireLease stays authoritative
// for races and direct door invocations): the current holder when it is
// live, null when the lease is free to take. A reborn runner always
// holds a new pid, so ANY live holder means the rebirth must refuse —
// before it retires the parked generation's panes out from under the
// holder's feet.
export function liveLeaseHolder(job: JobRecord): string | null {
  if (!job.lease || leaseExpired(job)) return null
  return pidAlive(leaseHolderPid(job.lease)) ? job.lease.holder : null
}

export const LEASE_HELD_BY_LIVE_ORCHESTRATOR = "LEASE_HELD_BY_LIVE_ORCHESTRATOR"
// The mutex half the interview found missing (j-93d652 gaps.md #2:
// "double-continue split brain; the lease is not a mutex"): acquiring
// over a LIVE holder refuses — a second `whl continue` must never
// attach to a job an alive orchestrator is already beating. A holder
// that is expired OR whose pid is dead may be stolen (epoch bumps).
export function acquireLease(job: JobRecord, holder: string): void {
  if (job.lease && job.lease.holder !== holder && !leaseExpired(job) && pidAlive(leaseHolderPid(job.lease))) {
    appendEvent(job.sid, {
      actor: "orchestrator",
      kind: "lease.refused",
      jid: job.id,
      holder: job.lease.holder,
      attemptedBy: holder,
    })
    throw new Error(`${LEASE_HELD_BY_LIVE_ORCHESTRATOR}: ${job.lease.holder} — one writer per job`)
  }
  const epoch = (job.lease?.epoch ?? 0) + 1
  job.lease = {
    holder,
    epoch,
    renewed: new Date().toISOString(),
    expires: new Date(Date.now() + LEASE_TTL_MS).toISOString(),
  }
  saveJob(job)
  appendEvent(job.sid, { actor: "orchestrator", kind: "lease.acquired", jid: job.id, epoch, holder })
}

// Renewal is best-effort and cheap (one fs write per engine beat): the
// lease record must never break the run it observes. It returns false
// when the lease is no longer OURS — the holder or epoch moved under
// us (a steal, a second orchestrator) — so the beating engine can stop
// relaying instead of split-braining the job (the interview's #2 gap).
export function renewLeaseOf(job: JobRecord, holder?: string): boolean {
  if (!job.lease) return true
  if (holder !== undefined && (job.lease.holder !== holder)) return false
  job.lease.renewed = new Date().toISOString()
  job.lease.expires = new Date(Date.now() + LEASE_TTL_MS).toISOString()
  try {
    saveJob(job)
  } catch {}
  return true
}

// Expired past its TTL plus a grace period (one missed beat under load
// is noise, not death).
export function leaseExpired(job: JobRecord, graceMs = LEASE_TTL_MS): boolean {
  if (!job.lease?.expires) return false
  return Date.now() > Date.parse(job.lease.expires) + graceMs
}

export function orphanJob(job: JobRecord, reason: string, panesRemaining: number): JobRecord {
  if (job.state !== "running") return job
  const at = new Date().toISOString()
  job.state = "orphaned"
  job.orphan = { reason, panesRemaining, at }
  saveJob(job)
  appendEvent(job.sid, { actor: "sweep", kind: "job.orphaned", jid: job.id, reason, panesRemaining })
  wakeFirstMate(job, `orphaned (${reason}) — continue or abort it`, null)
  return job
}

// Pause parks a drained Job (ADR 5): panes retired, finished units stay
// finished, in-flight units stay open for a resumed session. Not a
// finish — no receipt.
export function pauseJob(job: JobRecord, reason: string, panesRemaining: number): JobRecord {
  job.state = "paused"
  job.finished = undefined
  job.pause = { reason, panesRemaining, at: new Date().toISOString() }
  saveJob(job)
  appendEvent(job.sid, { actor: "orchestrator", kind: "job.paused", jid: job.id, reason, panesRemaining })
  // issue #295 — pause retires the panes (ADR 5); the parked worktree
  // rests clean, and a continue re-seeds through the same guarded doors
  releaseConfigsWithTrace(job, "orchestrator")
  return job
}

// Continue is user-decided, never automatic, and never hard-capped —
// the counter is a soft warning in `jobs`, not a gate (the relaunch
// cap guarded crash-loops; a typed continue is deliberate).
// CLAIM THE REVIVAL BEFORE THE SPAWN (gate-r22 momentum-50): flip a
// parked record to running — with the same write-site guards
// continueJob carries (the twin revival stands; a superseding receipt
// stands) — BEFORE the runner child exists to read it. The child's
// boot enforces the stand-down law on "not running", so spawning
// against a still-paused record lets a fast child kill its own
// revival while the parent then writes a running receipt naming the
// dead child. A record already reading "running" (a fresh booking)
// claims nothing and bumps nothing — `continues` counts revivals.
export function claimRevivalFlip(job: JobRecord): { ok: true } | { ok: false; why: string } {
  const fresh = loadJob(job.sid, job.id) ?? job
  // THE TWIN REVIVAL (gate-r21 momentum-40): a fresh record already
  // running over a non-running snapshot is another writer's revival —
  // its runner holds the lease and keeps the record. Stand down.
  if (fresh.state === "running" && job.state !== "running") {
    appendEvent(job.sid, {
      actor: "levy",
      kind: "job.continue.twin-revival",
      jid: job.id,
      why: `another revival (crowned by the live lease) landed — the leader's record stands`,
    })
    Object.assign(job, fresh)
    return { ok: false, why: `another revival holds ${job.id} — the leader's record stands` }
  }
  // a differing receipt stands (abort/pause/orphan/retired flips
  // landed inside the ceremony window)
  if (fresh.state !== job.state && fresh.state !== "running") {
    appendEvent(job.sid, {
      actor: "levy",
      kind: "job.continue.superseded",
      jid: job.id,
      why: `the record flipped to ${fresh.state} during the revival ceremony — the receipt stands`,
    })
    Object.assign(job, fresh)
    return { ok: false, why: `the record flipped to ${fresh.state} during the revival ceremony — the receipt stands` }
  }
  if (fresh.state !== "running") {
    fresh.state = "running"
    fresh.continues = (fresh.continues ?? 0) + 1
    fresh.pause = undefined
    fresh.abort = undefined
    fresh.orphan = undefined
    fresh.finished = undefined
    saveJob(fresh)
    appendEvent(job.sid, { actor: "levy", kind: "job.claimed", jid: job.id })
  }
  Object.assign(job, fresh)
  return { ok: true }
}

export function continueJob(job: JobRecord, pid: number): JobRecord {
  // the FIFTH writer joins the single-act law (gate-r11 principles-33):
  // the caller holds a boot-time snapshot across a LONG ceremony (the
  // drain rebirth spans minutes; continue's straggler retire 30s/pane)
  // — an abort/pause/orphan flip landing inside that window must
  // survive this write, not be clobbered back to running with its
  // receipt deleted and a live pid stamped. The FRESH record decides:
  // a receipt that differs from the caller's snapshot STANDS (the
  // operator superseded the revival); the live pid is recorded so
  // `whl continue` can re-claim, and the flip operates on the fresh
  // record so ceremony-time writes (lease, spawned panes) survive.
  // RETIRED is a differing receipt too (gate-r14 questions-10): the
  // fail button writes state:"retired" + a failed receipt on a PARKED
  // job (it refuses only running), and retired is not continuable by
  // design — the only way this window ever sees it is the exact race
  // the law was written for. Every state except "running" carries (or
  // implies) a receipt; resurrecting any of them splits the brain.
  const fresh = loadJob(job.sid, job.id) ?? job
  // THE TWIN REVIVAL (gate-r21 momentum-40): the caller's snapshot is
  // PARKED (this ceremony IS a revival; the running-flip is its own
  // tail, not yet executed), so a fresh record already reading
  // "running" is ANOTHER writer's revival that landed mid-ceremony —
  // its runner holds the lease and keeps the record. Stamp our pid
  // over the leader's and the record names a dead child while a live
  // lease beats beside it — the exact double-continue residue the
  // booking probe then orphans a live run on (momentum-41). Stand down
  // ENTIRELY, the superseded-receipt's spirit one divergence wider:
  // no flip, no bump, no pid — the leader's record stands.
  if (fresh.state === "running" && job.state !== "running") {
    appendEvent(job.sid, {
      actor: "levy",
      kind: "job.continue.twin-revival",
      jid: job.id,
      pid,
      why: `another revival (crowned by the live lease) landed mid-ceremony — the leader's record stands; the caller's child dies at the lease it never won`,
    })
    Object.assign(job, fresh) // the caller's reference mirrors the leader's record
    return job
  }
  const superseded = fresh.state !== job.state && fresh.state !== "running"
  if (superseded) {
    fresh.pid = pid
    saveJob(fresh)
    appendEvent(job.sid, {
      actor: "levy",
      kind: "job.continue.superseded",
      jid: job.id,
      pid,
      why: `the record flipped to ${fresh.state} during the revival ceremony — the receipt stands; the pid is recorded`,
    })
    Object.assign(job, fresh) // the caller's reference stays coherent with the disk
    return job
  }
  fresh.state = "running"
  fresh.continues = (fresh.continues ?? 0) + 1
  fresh.pause = undefined
  fresh.abort = undefined
  fresh.orphan = undefined
  fresh.finished = undefined
  fresh.pid = pid
  saveJob(fresh)
  Object.assign(job, fresh) // same: the flip lands on the fresh record, the caller's reference mirrors it
  appendEvent(job.sid, {
    actor: "levy",
    kind: "job.continued",
    jid: job.id,
    pid,
    continues: fresh.continues,
  })
  return job
}

// The session id is booked the moment the host tool reports it —
// write-ahead, so even a SIGKILLed orchestrator leaves a resumable pane.
export function setPaneSession(job: JobRecord, label: string, sessionId: string): JobRecord {
  const pane = job.panes.find((p) => p.label === label)
  if (!pane?.transcript || pane.transcript.session_id === sessionId) return job
  pane.transcript.session_id = sessionId
  saveJob(job)
  appendEvent(job.sid, { actor: "orchestrator", kind: "pane.session", jid: job.id, label, session_id: sessionId })
  return job
}

// Rebuild a Job record purely from the event log — proves the log is the
// source and the record is a projection.
export function projectJob(sid: string, jid: string): JobRecord | null {
  const events = readEvents(sid).filter((e) => e.jid === jid)
  if (events.length === 0) return null
  const born = events.find((e) => e.kind === "job.born")
  if (!born) return null
  const job: JobRecord = {
    id: jid,
    sid,
    stoodUpBy: (born.actor as StoodUpBy) ?? "standalone",
    workflow: "fan-out",
    task: String(born.task ?? ""),
    dir: String(born.dir ?? ""),
    spur: normalizeSpur(born.spur ?? born.dag),
    state: "running",
    created: born.ts,
    panes: [],
  }
  for (const e of events) {
    if (e.kind === "pane.born") {
      job.panes.push({
        label: String(e.label),
        pane: e.pane as string | undefined,
        unit: e.unit as string | undefined,
        parent: e.parent as Parent | undefined,
        transcript: e.transcript as TranscriptPointer | undefined,
        seed: e.seed as SeedPointer | undefined,
        born: e.ts,
      })
    } else if (e.kind === "pane.died") {
      const pane = job.panes.find((p) => p.label === e.label)
      if (pane) pane.died = e.ts
    } else if (e.kind === "pane.alive") {
      const pane = job.panes.find((p) => p.label === e.label)
      if (pane) pane.died = undefined
    } else if (e.kind === "pane.session") {
      const pane = job.panes.find((p) => p.label === e.label)
      if (pane?.transcript) pane.transcript.session_id = String(e.session_id)
    } else if (e.kind === "job.paused") {
      job.state = "paused"
      job.finished = undefined
      job.pause = {
        reason: String(e.reason ?? ""),
        panesRemaining: Number(e.panesRemaining ?? 0),
        at: e.ts,
      }
    } else if (e.kind === "job.continued") {
      job.state = "running"
      job.continues = Number(e.continues ?? (job.continues ?? 0) + 1)
      job.pause = undefined
      job.abort = undefined
      job.orphan = undefined
      job.finished = undefined
      job.pid = e.pid as number | undefined
    } else if (e.kind === "job.retired") {
      job.state = "retired"
      job.finished = e.ts
      job.receipt = e.receipt as Receipt
    } else if (e.kind === "job.aborted") {
      job.state = "aborted"
      job.finished = e.ts
      job.abort = {
        reason: String(e.reason ?? ""),
        panesRemaining: Number(e.panesRemaining ?? 0),
        finished: e.ts,
      }
    } else if (e.kind === "job.orphaned") {
      job.state = "orphaned"
      job.orphan = {
        reason: String(e.reason ?? ""),
        panesRemaining: Number(e.panesRemaining ?? 0),
        at: e.ts,
      }
    } else if (e.kind === "wake.consumed") {
      job.consumed = { at: e.ts, via: "fork", label: String(e.label ?? "") }
    } else if (e.kind === "job.relaunched") {
      // historical: relaunch was absorbed into continue (ADR 5, M3) —
      // old traces still replay
      job.state = "running"
      job.relaunches = Number(e.relaunches ?? (job.relaunches ?? 0) + 1)
      job.orphan = undefined
      job.finished = undefined
      job.pid = e.pid as number | undefined
    }
  }
  return job
}

export function listJobs(sid?: string): JobRecord[] {
  if (!existsSync(sessionsRoot())) return []
  const sessions = sid
    ? [sid]
    : readdirSync(sessionsRoot(), { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
  const jobs: JobRecord[] = []
  for (const s of sessions) {
    const root = join(sessionDir(s), "jobs")
    if (!existsSync(root)) continue
    for (const j of readdirSync(root)) {
      const path = join(root, j, "job.json")
      if (existsSync(path)) jobs.push(readJson<JobRecord>(path))
    }
  }
  return jobs.sort((a, b) => a.created.localeCompare(b.created) || a.id.localeCompare(b.id))
}

// ADR 0010 — the doorbell is a last resort, never a silent one: the
// wake audit names every job whose wake fell out of band (doorbell or
// queued, never consumed), so a brownout's leftovers surface on the
// next `whl audit` instead of rotting in job.json. The fork rung's
// why is the diagnosis (it is the rung that was supposed to work).
//
// Issue #124 — a fork-booked wake was invisible here: consumed was
// booked on courier birth, so a wake whose prompt never reached a live
// turn (the reaper race: "idle" before first work) audited as
// delivered. The courier now writes a receipt — worked:true/false —
// and the audit surfaces a never-worked courier for a re-drain.
export type WakeAuditRow = { jid: string; task: string; at: string; delivery: string; why: string }

export function wakeAudit(jobs: JobRecord[]): WakeAuditRow[] {
  return jobs
    .filter((j): j is JobRecord & { woke: NonNullable<JobRecord["woke"]> } => {
      if (!j.woke) return false
      if (!j.consumed && (j.woke.delivery === "doorbell" || j.woke.delivery === "queued")) return true
      if (j.woke.delivery === "fork" && courierNeverWorked(j)) return true
      return false
    })
    .sort((a, b) => b.woke.at.localeCompare(a.woke.at))
    .map((j) => ({
      jid: j.id,
      task: j.task,
      at: j.woke.at,
      delivery: j.woke.delivery,
      why:
        j.woke.delivery === "fork"
          ? "courier pane closed without ever working — the wake prompt never reached a live turn; drain it again"
          : j.woke.delivery === "queued"
            ? "rail spawner receipt waits at wake.json — poll it from the commissioning rail, or clear it if that rail is gone"
            : j.woke.rungs?.filter((r) => r.rung === "fork").at(-1)?.why ??
              j.woke.rungs?.filter((r) => !r.ok).at(-1)?.why ??
              j.woke.message,
    }))
}

// The courier receipt (issue #124): forkLevy's reaper writes
// courier.json {worked: boolean} beside the job. Absent (pre-fix runs
// or no fork) means unknown, not failed — the audit never guesses.
function courierNeverWorked(job: JobRecord): boolean {
  if (!job.dir) return false
  try {
    const receipt = JSON.parse(readFileSync(join(job.dir, "courier.json"), "utf8")) as { worked?: unknown }
    return receipt?.worked === false
  } catch {
    return false
  }
}

export function findJobByDir(dir: string): JobRecord | null {
  return listJobs().find((job) => job.dir === dir) ?? null
}

// Materialize a run directory for a job: task.txt, a workflow.toml
// snapshot, and the hooks it references copied alongside — self-contained.
export function materializeRunDir(
  runDir: string,
  task: string,
  manifestPath: string,
): { taskPath: string; manifestPath: string } {
  mkdirSync(runDir, { recursive: true })
  const taskPath = join(runDir, "task.txt")
  writeFileSync(taskPath, `${task}\n`)
  const snapshot = join(runDir, "workflow.toml")
  cpSync(manifestPath, snapshot)
  const source = join(manifestPath, "..")
  const hooksSrc = join(source, "hooks")
  if (existsSync(hooksSrc)) cpSync(hooksSrc, join(runDir, "hooks"), { recursive: true })
  writeWorkerPermissions(runDir)
  return { taskPath, manifestPath: snapshot }
}

// Workers start in a unit dir; opencode's external-directory boundary is
// its startup cwd, so touching anything outside the unit prompts every
// time. A per-run opencode.json (project config, discovered by walking
// up from cwd) allows exactly this run's tree — scoped, no global edit.
// Two spellings: the given path (what briefs quote) AND its realpath
// (what opencode canonicalizes its project root to). On /tmp-style
// symlinked roots the two differ and a one-form glob leaks prompts.
export function modelIn(dir: string): string | undefined {
  try {
    return loadManifest(dir).workflow.model
  } catch {
    return undefined
  }
}

export function splitModel(model: string): { provider: string; id: string } {
  const slash = model.indexOf("/")
  return { provider: model.slice(0, slash), id: model.slice(slash + 1) }
}

export function writePiSettings(dir: string, model: string): void {
  const { provider, id } = splitModel(model)
  mkdirSync(join(dir, ".pi"), { recursive: true })
  writeFileSync(
    join(dir, ".pi", "settings.json"),
    `${JSON.stringify({ defaultProvider: provider, defaultModel: id }, null, 2)}\n`,
  )
}

// -- run-scoped project-config guard (issue #295) --------------------------
//
// The four writer doors below read-modify-write <dir>/opencode.json on
// one premise: the worker's cwd is a harness-owned sandbox dir, where
// the file is run-local debris that dies with the job dir. A spur
// worktree breaks the premise (j-dd28ac, issue #295): the cwd IS a git
// worktree, the file is the project's COMMITTED config, and one boot
// left 23 allow-lines in it that no retire ever removed — a dirty tree
// every clean-tree gate then trips. The file channel cannot move
// (herdr's agent start carries no env, opencode no --config — the
// spawn receipt in opencode-host), so the write is GUARDED instead:
// when the target sits inside a git work tree, its pristine bytes (or
// its absence) are snapshotted once under the harness home, the guard
// fingerprints its own last write, and the terminal transitions —
// finish, abort, fail, pause — restore the pristine state (the run
// door repairs crash leftovers at its next boot). Restore REFUSES to
// clobber bytes the guard did not write: a human edit mid-run stays,
// the refusal logs and the snapshot stays visible. A guard that cannot
// snapshot fails OPEN — the isolation write proceeds unguarded, the
// pre-#295 behavior: losing isolation is the r4 auth-modal incident, a
// dirty tree is the status quo.
type ConfigGuard = {
  path: string
  // original bytes; null = the file did not exist (restore deletes it)
  pristine: string | null
  // sha256 of the last bytes a guarded writer wrote; "" until then
  lastWritten: string
  takenAt: string
}

function configGuardsRoot(): string {
  return join(homeRoot(), "config-guards")
}

function guardPathFor(cfgPath: string): string {
  return join(configGuardsRoot(), `${createHash("sha256").update(resolve(cfgPath)).digest("hex")}.json`)
}

function sha256Text(s: string): string {
  return createHash("sha256").update(s).digest("hex")
}

// tracked or not does not matter — a NEW untracked opencode.json
// dirties `git status` just the same (#295's sibling shape)
function insideGitWorkTree(dir: string): boolean {
  try {
    const out = execFileSync("git", ["-C", dir, "rev-parse", "--is-inside-work-tree"], {
      timeout: 5_000,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
    return out.trim() === "true"
  } catch {
    return false // no git / unusable git: today's unguarded behavior
  }
}

// TWIN WARNING: engines/engine.ts worktreeLadderOf walks spur source →
// .git the same way (its env/ledger arms live rail-side; the store
// sees only records) — keep the two walks in step.
function worktreeRootOf(source: string): string | undefined {
  let here = resolve(source)
  for (let up = 0; up < 8; up++) {
    if (existsSync(join(here, ".git"))) return here
    const parent = resolve(join(here, ".."))
    if (parent === here) break
    here = parent
  }
  return undefined
}

// The ONE wrapper every writer door wraps its file write in: snapshot
// before the first write, fingerprint after — restore (below) tells
// ours from a human's by those two marks.
function writeGuardedConfig(cfgPath: string, write: () => void): void {
  let guarded = false
  try {
    if (insideGitWorkTree(join(cfgPath, ".."))) {
      const g = guardPathFor(cfgPath)
      if (!existsSync(g)) {
        const pristine = existsSync(cfgPath) ? readFileSync(cfgPath, "utf8") : null
        writeJson(g, { path: resolve(cfgPath), pristine, lastWritten: "", takenAt: new Date().toISOString() } satisfies ConfigGuard)
      }
      guarded = true
    }
  } catch (err) {
    // fail open — see the block comment: the isolation write must not
    // die because its guard could not be booked
    console.error(`config guard: booking ${cfgPath} failed (${err instanceof Error ? err.message : String(err)}) — write proceeds unguarded`)
  }
  write()
  if (!guarded) return
  try {
    const g = guardPathFor(cfgPath)
    const guard = readJson<ConfigGuard>(g)
    guard.lastWritten = existsSync(cfgPath) ? sha256Text(readFileSync(cfgPath, "utf8")) : ""
    writeJson(g, guard)
  } catch {
    // the write stands unfingerprinted — restore then matches only
    // pristine bytes (conservative: divergent bytes refuse, never
    // clobber)
  }
}

// Restore every guard no LIVE job claims. Claims: a running or
// orphaned job's pane cwds (where the writers actually wrote), its
// spur source, and the source's worktree root — orphaned counts as
// claimed because its panes may still breathe; the terminal states
// have already flipped the record away from running before calling
// here. The run door calls this at boot to repair crash leftovers.
export function restoreGuardedConfigs(): { restored: string[]; refused: { path: string; why: string }[] } {
  const out = { restored: [] as string[], refused: [] as { path: string; why: string }[] }
  const root = configGuardsRoot()
  let files: string[]
  try {
    if (!existsSync(root)) return out
    files = readdirSync(root)
  } catch {
    return out // an unreadable guard dir never blocks a door (book) or a retire
  }
  const claims: string[] = []
  let jobs: ReturnType<typeof listJobs> = []
  try {
    jobs = listJobs()
  } catch {
    // no readable job records → nothing claims anything → all guards
    // are stale (the boot-repair path after a store wipe)
  }
  for (const job of jobs) {
    if (job.state !== "running" && job.state !== "orphaned") continue
    for (const p of job.panes) if (p.transcript?.cwd) claims.push(p.transcript.cwd)
    if (job.spur?.source) {
      claims.push(job.spur.source)
      const wt = worktreeRootOf(job.spur.source)
      if (wt) claims.push(wt)
    }
  }
  for (const f of readdirSync(root)) {
    if (!f.endsWith(".json")) continue
    const gpath = join(root, f)
    let guard: ConfigGuard
    try {
      guard = readJson<ConfigGuard>(gpath)
    } catch {
      continue // an unreadable guard file is debris, never a blocker
    }
    const dir = join(guard.path, "..")
    if (claims.some((c) => under(dir, resolve(c)))) continue // a live run still owns it
    try {
      const current = existsSync(guard.path) ? readFileSync(guard.path, "utf8") : null
      const isPristine = guard.pristine === null ? current === null : current === guard.pristine
      const isOurs = current !== null && guard.lastWritten !== "" && sha256Text(current) === guard.lastWritten
      if (!isPristine && !isOurs) {
        const why = "bytes this guard did not write (a human edit?) — left in place, snapshot kept"
        console.error(`config guard: ${guard.path} — ${why}: ${gpath}`)
        out.refused.push({ path: guard.path, why })
        continue
      }
      if (guard.pristine === null) rmSync(guard.path, { force: true })
      else writeFileSync(guard.path, guard.pristine)
      rmSync(gpath, { force: true })
      out.restored.push(guard.path)
    } catch (err) {
      console.error(`config guard: restoring ${guard.path} failed (${err instanceof Error ? err.message : String(err)}) — snapshot kept`)
    }
  }
  return out
}

// the terminal transitions' release: guards go back, refusals surface
// on the trace (zen 5 — the trace is the truth; the guard dir's
// emptiness is the observable state)
function releaseConfigsWithTrace(job: JobRecord, actor: string): void {
  const out = restoreGuardedConfigs()
  for (const path of out.restored) appendEvent(job.sid, { actor, kind: "config.restored", jid: job.id, path })
  for (const r of out.refused) appendEvent(job.sid, { actor, kind: "config.restore-refused", jid: job.id, path: r.path, why: r.why })
}

// opencode's CLI dropped --model from the root command (2026-10
// upgrade), so a worker's model — workflow-level or the per-member
// override — rides the config layer instead: the sandbox opencode.json
// the worker discovers from its startup cwd. Read-modify-write:
// writeWorkerPermissions has usually already shaped this file.
export function writeOpencodeModel(dir: string, model: string): void {
  const cfgPath = join(dir, "opencode.json")
  writeGuardedConfig(cfgPath, () => {
    try {
      const cfg = existsSync(cfgPath)
        ? (JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>)
        : {}
      cfg.$schema ??= "https://opencode.ai/config.json"
      cfg.model = model
      writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`)
    } catch {
      // model pinning is best-effort; the global default still applies
    }
  })
}

// Per-mind model SETTINGS, same config layer as the pin: read-modify-
// write the sandbox opencode.json, merging into
// provider.<p>.models.<id>.<key> (the schema's own options home —
// verified against opencode v2.1.4's config.json schema). Preserves
// whatever permissions/model already shaped the file.
export function writeOpencodeModelSettings(
  dir: string,
  model: string,
  settings: { temperature?: number },
): void {
  const cfgPath = join(dir, "opencode.json")
  writeGuardedConfig(cfgPath, () => {
    try {
      const cfg = existsSync(cfgPath)
        ? (JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>)
        : {}
      cfg.$schema ??= "https://opencode.ai/config.json"
      const { provider, id } = splitModel(model)
      const providers = (cfg.provider ?? {}) as Record<string, unknown>
      const entry = (providers[provider] ?? {}) as Record<string, unknown>
      const models = (entry.models ?? {}) as Record<string, unknown>
      const modelEntry = (models[id] ?? {}) as Record<string, unknown>
      for (const [key, value] of Object.entries(settings)) {
        if (value !== undefined) modelEntry[key] = value
      }
      models[id] = modelEntry
      entry.models = models
      providers[provider] = entry
      cfg.provider = providers
      writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`)
    } catch {
      // settings pinning is best-effort; the model pin still applies
    }
  })
}

// Grant one more root to a live worker's permission file — durable for
// the next session start; the current dialog is cleared by the rail.
// A degenerate root ("/", "") is refused: one temp allow must never
// whitelist the whole disk for the next session (j-b6067c granted
// "/**" by parent-stripping /tmp). The glob spelling itself is the
// predicate's (grantRoot) — one form-writer, not two.
export function addWorkerRoot(runDir: string, root: string): void {
  if (root === "" || root === "/") return
  const cfgPath = join(runDir, "opencode.json")
  writeGuardedConfig(cfgPath, () => {
    try {
      const cfg = existsSync(cfgPath)
        ? (JSON.parse(readFileSync(cfgPath, "utf8")) as { permission?: { external_directory?: Record<string, string> } })
        : {}
      cfg.permission ??= {}
      cfg.permission.external_directory ??= { "*": "ask" }
      grantRoot(cfg.permission.external_directory, root)
      writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`)
    } catch {
      // permissions are best-effort; the dialog decision still applies
    }
  })
}

// Temp scratch is pre-seeded, not re-allowed beat after beat (j-b6067c:
// five /tmp dialogs, one per 30s beat). The ALLOWED SET is the
// canonical predicate's projection (permission.ts allowGlobs) — this
// writer owns only the file: temp scratch, the run's tree, and the
// scope's roots ride along from session start, so a mktemp/git/pip
// write never prompts.
// A worker pane must never inherit the HUMAN's interactive surface:
// global MCP servers and integrations can pop auth chrome ("connect to
// integration") that no API field exposes, hanging an innocent pane
// until a human clicks (the r4 divide-pane incident). Project config
// overrides a global server by NAME via enabled:false (probe-tested
// 2026-10-27: the sandbox opencode.json re-declaring the user's
// servers neutralized them — `opencode mcp list` → "No MCP servers
// configured"). Best-effort: an unparseable list changes nothing.
let mcpNamesCache: string[] | null = null
export function globalMcpNames(): string[] {
  if (mcpNamesCache !== null) return mcpNamesCache
  try {
    const out = execFileSync("opencode", ["mcp", "list"], { timeout: 20_000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
    // the CLI decorates rows ("✓**  name  connected") — glyph, bold
    // markers, spaces; the name is the first token after them (r7's
    // momentum-1: without '*' in the skip class the regex matched
    // NOTHING and the isolation failed OPEN, silently)
    mcpNamesCache = [...out.matchAll(/^[✓✖●○!x\s*]+([A-Za-z0-9_.-]+)\s/gm)].map((m) => m[1])
  } catch {
    mcpNamesCache = []
  }
  return mcpNamesCache!
}

export function writeWorkerPermissions(runDir: string, extraRoots: string[] = []): void {
  const cfgPath = join(runDir, "opencode.json")
  // guarded (issue #295): in a spur worktree this file is the project's
  // committed config — snapshot pristine, restore on retire
  writeGuardedConfig(cfgPath, () => {
  try {
    // MERGE, never clobber (issue #249): a unit dir may already carry
    // the model pin and provider settings from an earlier generation —
    // the isolation keys (permission, mcp) FORCE-win, everything else
    // the sandbox earned survives the re-seed. A TORN/UNREADABLE prior
    // must not kill the isolation write (gate-r1 tests-36: the parse
    // sat inside the one outer catch that swallows everything — one
    // corrupt file silently re-granted the unit the operator's
    // interactive global config, #249's own failure reintroduced by
    // this feature): isolation wins over merge-preservation.
    let prior: Record<string, unknown> = {}
    if (existsSync(cfgPath)) {
      try {
        prior = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>
      } catch {
        prior = {} // the corrupt prior is replaced, not obeyed
      }
    }
    const config: Record<string, unknown> = {
      ...prior,
      $schema: "https://opencode.ai/config.json",
      permission: { external_directory: allowGlobs([runDir, ...extraRoots]) },
    }
    try {
      const model = modelIn(runDir)
      if (model) config.model = model
    } catch {
      // a sandbox dir with no discoverable model stays model-less —
      // the isolation write must survive that (the whole point)
    }
    const mcp = globalMcpNames()
    // THE ISOLATION KEYS FORCE-WIN UNCONDITIONALLY (gate-r31 tests-1):
    // the empty-probe path (no opencode on PATH, the 20s timeout under
    // load, the process-wide cache poisoned at []) used to inherit the
    // prior file's ENABLED mcp servers — the force-win was keyed on
    // mcp.length > 0, so a failed probe silently re-granted every
    // server the prior generation (or anyone who could write the unit
    // dir) declared enabled. An empty probe STRIPS the block; a live
    // probe re-seeds it disabled-only.
    config.mcp = Object.fromEntries(mcp.map((name) => [name, { type: "stdio", command: ["true"], enabled: false }]))
    writeFileSync(cfgPath, `${JSON.stringify(config, null, 2)}\n`)
  } catch {
    // permissions scoping is best-effort; the run works without it
  }
  })
}
