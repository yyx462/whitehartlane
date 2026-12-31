import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { parse as parseToml } from "smol-toml"
import { isReservedSlug, mintJobId, validateJobType, type JobType } from "./jobs.ts"
import { summarizeRunHealth } from "./dispatcher.ts"
import { agentLadders, asLevel, defaultLevel, ladderWorker, refuseDirectModels, type Level } from "./models.ts"
import { createRuntime, isValidAgent, VALID_AGENTS, type AgentRuntime, type StartSessionOpts } from "./runtime.ts"
import type { EffortLevel, RunMode, Store } from "./store.ts"
import { allocateWorktree, type WorktreeAllocation } from "./worktree.ts"

export type SpurUnit = { id: string; brief: string; agent?: string; level?: Level; min_effort?: EffortLevel }
export type SpurMember = { name: string; brief: string; agent?: string; initiates?: boolean; level?: Level }
export type RelativeDeadline = { inspect: number; abort: number }
type StageBase = { id: string; agent?: string; depends_on?: string[]; check?: string }
export type SpurStage =
  | (StageBase & { topology: "gate"; run: string })
  | (StageBase & { topology: "solo"; brief: string; level?: Level })
  | (StageBase & { topology: "parallel"; preamble?: string; units: SpurUnit[]; level?: Level })
  | (StageBase & { topology: "exchange"; preamble?: string; max_turns?: number; members: SpurMember[]; level?: Level })

export type SpurSpec = {
  name: string; agent: string; level?: Level; effort: EffortLevel; max_rounds: number
  slots: number; deadline_s: number; mode: RunMode; roots: string[]; command?: string[]; type?: JobType
  relative_deadline?: RelativeDeadline; stages: SpurStage[]
}
export type SpurRunOpts = {
  repo: string; level?: Level; effort?: EffortLevel; max_rounds?: number; slots?: number
  deadline_s?: number; env?: Record<string, string>; runDir?: string; runKind?: string; team?: string
}
export type StageResult = { id: string; topology: string; ok: boolean; outputs: Record<string, string>; worktrees?: Record<string, { worktree: string; branch?: string }>; reason?: string; cut?: string[]; inspected?: string[] }
export type SpurResult = {
  ok: boolean; runId: string; jobId: string; status: "done" | "failed"; effort: EffortLevel
  modelsUsed: string[]; stages: StageResult[]; outputs: Record<string, string>; reason?: string
}
export type SpurDeps = {
  runtimeFactory?: (opts: Pick<StartSessionOpts, "agent" | "show">) => AgentRuntime
  worktreeFactory?: (repo: string, runId: string) => WorktreeAllocation
  jevRunner?: (prompt: string) => "allow" | "deny" | null
}

const EFFORT_RANK: Record<EffortLevel, number> = { low: 1, medium: 2, high: 3 }
const ALLOWED_TOP = new Set(["name", "agent", "level", "effort", "max_rounds", "slots", "deadline_s", "mode", "roots", "command", "type", "relative_deadline"])
const ALLOWED_STAGE = new Set(["id", "topology", "run", "brief", "preamble", "units", "members", "max_turns", "check", "agent", "level", "depends_on"])

function parseDependsOn(raw: unknown, ctx: string): string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.some((d) => typeof d !== "string" || !d.trim())) throw new Error(`${ctx}: depends_on must be an array of non-empty strings`)
  return raw.map((d) => d.trim())
}

// "inspect/abort" as multiples of T, the median landing time of the landed majority.
function parseRelativeDeadline(raw: unknown, ctx: string): RelativeDeadline | undefined {
  if (raw === undefined) return undefined
  const m = typeof raw === "string" ? /^(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/.exec(raw.trim()) : null
  if (!m) throw new Error(`${ctx}: relative_deadline must be "inspect/abort", e.g. "3/6" (got ${JSON.stringify(raw)})`)
  const inspect = Number(m[1]), abort = Number(m[2])
  if (!(inspect >= 1 && abort > inspect)) throw new Error(`${ctx}: relative_deadline needs 1 <= inspect < abort (got "${raw}")`)
  return { inspect, abort }
}

function validateStages(stages: SpurStage[], ctx = "spec"): boolean {
  const byId = new Map<string, string[]>()
  let hasDag = false
  for (const s of stages) {
    if (byId.has(s.id)) throw new Error(`${ctx}: duplicate stage id "${s.id}"`)
    const deps = parseDependsOn(s.depends_on, `${ctx} stage ${s.id}`)
    if (deps !== undefined) hasDag = true
    byId.set(s.id, deps ?? [])
  }
  if (!hasDag) return false
  const state = new Map<string, number>()
  const visit = (id: string) => {
    const st = state.get(id)
    if (st === 1) throw new Error(`${ctx}: dependency cycle involving "${id}"`)
    if (st === 2) return
    state.set(id, 1)
    for (const dep of byId.get(id)!) {
      if (!byId.has(dep)) throw new Error(`${ctx} stage "${id}": depends on unknown stage "${dep}"`)
      visit(dep)
    }
    state.set(id, 2)
  }
  for (const s of stages) visit(s.id)
  return true
}

function assertKeys(obj: Record<string, unknown>, allowed: Set<string>, ctx: string) {
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) throw new Error(`${ctx}: unknown field "${k}"`)
  }
}

export function parseSpurToml(tomlText: string, source = "spur.toml"): SpurSpec {
  const raw = parseToml(tomlText) as Record<string, unknown>
  for (const k of Object.keys(raw)) {
    if (k !== "spur" && k !== "stage") throw new Error(`${source}: unknown section "${k}"`)
  }
  refuseDirectModels(raw, source)
  const hdr = (raw.spur ?? {}) as Record<string, unknown>
  assertKeys(hdr, ALLOWED_TOP, `${source} [spur]`)
  if (typeof hdr.name !== "string" || !hdr.name.trim()) throw new Error(`${source}: [spur].name is required`)

  const rawStages = raw.stage
  if (!Array.isArray(rawStages) || rawStages.length === 0) throw new Error(`${source}: at least one [[stage]] is required`)

  const stages: SpurStage[] = rawStages.map((s, idx) => {
    const st = s as Record<string, unknown>
    assertKeys(st, ALLOWED_STAGE, `${source} [[stage]][${idx}]`)
    if (typeof st.id !== "string" || !st.id) throw new Error(`${source} [[stage]][${idx}]: id is required`)
    const depends_on = parseDependsOn(st.depends_on, `${source} stage ${st.id}`)
    if (st.agent !== undefined && typeof st.agent !== "string") throw new Error(`${source} stage ${st.id}: agent must be a string`)
    const base = { id: st.id, ...(st.agent !== undefined ? { agent: st.agent } : {}), ...(depends_on ? { depends_on } : {}), check: st.check as string | undefined }
    if (st.topology === "gate") {
      if (typeof st.run !== "string" || !st.run) throw new Error(`${source} stage ${st.id}: gate requires "run"`)
      return { ...base, topology: "gate", run: st.run }
    }
    if (st.topology === "solo") {
      if (typeof st.brief !== "string" || !st.brief) throw new Error(`${source} stage ${st.id}: solo requires "brief"`)
      return { ...base, topology: "solo", brief: st.brief, level: asLevel(st.level, `${source} stage ${st.id}.level`) }
    }
    if (st.topology === "parallel") {
      if (!Array.isArray(st.units) || st.units.length === 0) throw new Error(`${source} stage ${st.id}: parallel requires non-empty "units"`)
      for (const u of st.units as Record<string, unknown>[]) if (u.agent !== undefined && typeof u.agent !== "string") throw new Error(`${source} stage ${st.id}: unit agent must be a string`)
      return { ...base, topology: "parallel", preamble: st.preamble as string | undefined, units: st.units as SpurUnit[], level: asLevel(st.level, `${source} stage ${st.id}.level`) }
    }
    if (st.topology === "exchange") {
      const members = st.members as SpurMember[] | undefined
      if (!Array.isArray(members) || members.length < 2) throw new Error(`${source} stage ${st.id}: exchange requires >= 2 members`)
      if (members.filter((m) => m.initiates).length !== 1) throw new Error(`${source} stage ${st.id}: exchange requires exactly 1 initiates=true member`)
      for (const m of members) if (m.agent !== undefined && typeof m.agent !== "string") throw new Error(`${source} stage ${st.id}: member agent must be a string`)
      return { ...base, topology: "exchange", preamble: st.preamble as string | undefined, max_turns: st.max_turns as number | undefined, members, level: asLevel(st.level, `${source} stage ${st.id}.level`) }
    }
    throw new Error(`${source} stage ${st.id}: invalid topology "${String(st.topology)}"`)
  })
  validateStages(stages, source)

  return {
    name: hdr.name.trim(), agent: (hdr.agent as string) ?? "opencode",
    level: asLevel(hdr.level, `${source} [spur].level`), effort: (hdr.effort as EffortLevel) ?? "medium",
    max_rounds: (hdr.max_rounds as number) ?? 2, slots: (hdr.slots as number) ?? 3,
    deadline_s: (hdr.deadline_s as number) ?? 600, mode: (hdr.mode as RunMode) ?? "readonly",
    roots: (hdr.roots as string[]) ?? [], command: hdr.command as string[] | undefined,
    type: validateJobType(hdr.type, `${source} [spur].type`),
    relative_deadline: parseRelativeDeadline(hdr.relative_deadline, `${source} [spur].relative_deadline`), stages,
  }
}

export function runShell(command: string, cwd: string, env: Record<string, string>, timeoutMs = 120_000) {
  return new Promise<{ ok: boolean; code: number; stdout: string; stderr: string }>((resolvePromise) => {
    const child = spawn("sh", ["-c", command], { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8") })
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8") })
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL") } catch {}
      resolvePromise({ ok: false, code: 124, stdout, stderr: `${stderr}\ncommand timed out after ${timeoutMs}ms`.trim() })
    }, timeoutMs)
    child.once("exit", (code) => {
      clearTimeout(timer)
      const rc = code ?? 1
      resolvePromise({ ok: rc === 0, code: rc, stdout, stderr })
    })
  })
}

async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++
      results[idx] = await fn(items[idx])
    }
  })
  await Promise.all(workers)
  return results
}

function parseExchangeDirective(
  reply: string,
  memberNames: string[],
  allowStop: boolean,
): { kind: "stop"; body: string } | { kind: "to"; target: string; body: string } | null {
  const original = reply.split(/\r?\n/), lines = reply.replace(/```[\s\S]*?```/g, (fence) => fence.replace(/[^\n]/g, "")).split(/\r?\n/)
  const byLower = new Map(memberNames.map((n) => [n.toLowerCase(), n]))
  let stopBody: string | null = null
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i].replace(/^\s*(?:[-*>]+\s*)?(?:\*\*|__|`)?/, "")
    const stopM = /^STOP:(?:\*\*|__|`)?\s*([\s\S]*)/i.exec(trimmed)
    if (stopM) {
      const rest = [stopM[1], ...original.slice(i + 1)].join("\n").trim()
      if (allowStop) return { kind: "stop", body: rest }
      if (stopBody === null) stopBody = rest
      continue
    }
    const toM = /^TO:([a-z0-9_-]+):(?:\*\*|__|`)?\s*([\s\S]*)/i.exec(trimmed)
    if (toM) {
      const resolved = byLower.get(toM[1].toLowerCase())
      if (resolved) {
        const rest = [toM[2], ...original.slice(i + 1)].join("\n").trim()
        return { kind: "to", target: resolved, body: rest }
      }
    }
  }
  return stopBody !== null ? { kind: "stop", body: stopBody } : null
}

export async function runSpur(
  store: Store,
  specOrPath: SpurSpec | string,
  opts: SpurRunOpts,
  deps: SpurDeps = {},
): Promise<SpurResult> {
  const spec = typeof specOrPath === "string" ? parseSpurToml(readFileSync(specOrPath, "utf8"), specOrPath) : specOrPath
  refuseDirectModels(spec, "spec")
  refuseDirectModels(opts, "opts")
  const hasDag = validateStages(spec.stages, spec.name)
  const repo = resolve(opts.repo)
  const effort: EffortLevel = opts.effort ?? spec.effort
  const slots = Math.max(1, opts.slots ?? spec.slots)
  const deadlineMs = Math.max(1000, (opts.deadline_s ?? spec.deadline_s) * 1000)
  const laddersByAgent = new Map<string, Record<Level, string[]>>()
  const runLevel = asLevel(opts.level, "--level") ?? asLevel(spec.level, "[spur].level") ?? defaultLevel(effort)

  const name = spec.name.trim()
  if (isReservedSlug(name, opts.runKind === "review" ? [] : ["pr-review"])) {
    throw new Error(`[spur].name "${name}" is reserved — name the job for what it does, as YYYYMMDD-HHMMSS-<slug> (only a review run is called pr-review)`)
  }
  const runId = `r-${randomBytes(4).toString("hex")}`
  // One job for the whole spur: the parent and every spur-unit child carry the same minted id and type, so acp-board groups them.
  const jobId = mintJobId(name, runId)
  const jobType: JobType = opts.runKind === "review" ? "pr-review" : validateJobType(spec.type, "[spur].type") ?? "custom"
  const ownedRunDir = !opts.runDir
  const runDir = opts.runDir ?? join(tmpdir(), `whl-spur-${runId}`)
  mkdirSync(runDir, { recursive: true })
  store.createRun({ id: runId, kind: opts.runKind ?? "spur", team: opts.team ?? spec.name, agent: spec.agent, cwd: repo, status: "running", job_id: jobId, job_type: jobType })

  const stageResults: StageResult[] = []
  const allOutputs: Record<string, string> = {}
  const modelsUsed = new Set<string>()
  const stageKnowledgeIds = new Map<string, string>()
  const stageLastRunId = new Map<string, string>()
  // Seats the relative clock stopped: shouldStop keeps the ladder from walking to a fallback
  // rung once a seat is cut; live lets the clock stop a unit's worker while its prompt is pending.
  const cutIds = new Set<string>()
  const live = new Map<string, ReturnType<typeof ladderWorker>>()

  const openWorker = (stageId: string, unitId: string, brief: string, pin?: Level, unitCwd = repo, injectedKids?: string[], unitAgent?: string) => {
    const agent = unitAgent ?? spec.agent
    const level = asLevel(pin, `${stageId}.${unitId}: level`) ?? runLevel
    const id = `${runId}-${stageId}${unitId === "solo" ? "" : `-${unitId}`}`
    const unitTeam = `${opts.team ?? spec.name}:${stageId}${unitId === "solo" ? "" : `:${unitId}`}`
    stageLastRunId.set(stageId, id)
    store.createRun({ id, kind: "spur-unit", team: unitTeam, agent, cwd: unitCwd, worktree: unitCwd !== repo ? unitCwd : undefined, status: "running", job_id: jobId, job_type: jobType })
    if (injectedKids?.length) store.recordKnowledgeReads(injectedKids, { run_id: id, job_id: jobId, team: unitTeam, via: "spur_inject" })
    const unitRuntime = (deps.runtimeFactory ?? createRuntime)({ agent, show: false })
    const worker = ladderWorker(unitRuntime, {
      agent, cwd: unitCwd, mode: spec.mode, allowedRoots: spec.roots,
      brief, command: spec.command, env: { WHL_JOB_ID: jobId, WHL_RUN_ID: id, WHL_TEAM: unitTeam }, deadlineMs, jevRunner: deps.jevRunner,
      onEvent: (k, p) => {
        if (k === "model") {
          const mp = p as { model: string; sessionId?: string }
          modelsUsed.add(mp.model)
          if (mp.sessionId && !store.getRun(runId)?.session_id) store.updateRun(runId, { session_id: mp.sessionId })
          if (mp.sessionId) store.updateRun(id, { session_id: mp.sessionId })
        }
        store.appendEvent(runId, k, { stageId, unitId, ...(p as object) })
        store.appendEvent(id, k, p)
      },
    }, laddersByAgent.get(agent)![level], level, () => cutIds.has(id))
    live.set(id, worker)
    return { id, worker, settle: (err?: unknown) => store.updateRun(id, { status: err ? "failed" : "done", summary: (err ? (err as Error).message : `${stageId}.${unitId} done`).slice(0, 500) }) }
  }

  const runWorkerAndCheck = async (stageId: string, unitId: string, brief: string, check?: string, level?: Level, unitCwd = repo, injectedKids?: string[], unitAgent?: string) => {
    const { id, worker, settle } = openWorker(stageId, unitId, brief, level, unitCwd, injectedKids, unitAgent)
    try {
      let res = await worker.prompt(brief)
      const outPath = join(runDir, `${stageId}-${unitId}.txt`)
      writeFileSync(outPath, res.text, "utf8")
      if (check) {
        const env = { ...opts.env, WHL_UNIT: unitId, WHL_STAGE: stageId, WHL_REPO: unitCwd, WHL_RUN_DIR: runDir, WHL_OUTPUT_FILE: outPath }
        let chk = await runShell(check, unitCwd, env)
        if (!chk.ok) {
          store.appendEvent(runId, "check_revise", { stageId, unitId, stderr: chk.stderr || chk.stdout })
          res = await worker.prompt(`Stage check failed. Fix and resend.\n\n${(chk.stderr || chk.stdout).slice(0, 1500)}`)
          writeFileSync(outPath, res.text, "utf8")
          chk = await runShell(check, unitCwd, env)
          if (!chk.ok) throw new Error(`check failed after revise: ${(chk.stderr || chk.stdout).trim()}`)
        }
      }
      settle(); return { ok: true, text: res.text }
    } catch (err) { settle(err); throw err } finally {
      live.delete(id)
      await worker.stop()
    }
  }

  try {
    const agents = new Set([spec.agent, ...spec.stages.flatMap((s) => [s.agent, ...(s.topology === "parallel" ? s.units.map((u) => u.agent) : s.topology === "exchange" ? s.members.map((m) => m.agent) : [])])].filter((a): a is string => Boolean(a)))
    for (const a of agents) {
      laddersByAgent.set(a, agentLadders(a))
      if (!isValidAgent(a)) throw new Error(`Invalid agent "${a}" — expected one of ${[...VALID_AGENTS].join(", ")} (optional :profile)`)
    }
    const stageSummaries = new Map<string, string>()
    const upstreamPrefix = (deps?: string[]) => !hasDag || !deps?.length ? "" : `## Upstream Results (Blackboard)\n${deps.map((d) => {
      const text = (stageSummaries.get(d) ?? "").trim(), topic = `spur:${spec.name}:${d}`
      return `### ${d} (topic: ${topic})\n${text.length > 2000 ? `${text.slice(0, 2000)}\n[...truncated; call knowledge_search("${topic}") for full text]` : text}`
    }).join("\n\n")}`
    const withPrefix = (prefix: string, body?: string) => (prefix ? (body ? `${prefix}\n\n${body}` : prefix) : body)
    const executeStage = async (stage: SpurStage) => {
      store.appendEvent(runId, "stage_start", { id: stage.id, topology: stage.topology })
      const prefix = upstreamPrefix(stage.depends_on)
      const injectedKids = hasDag ? (stage.depends_on ?? []).map((d) => stageKnowledgeIds.get(d)).filter((x): x is string => Boolean(x)) : []
      let summary = ""
      if (stage.topology === "gate") {
        if (injectedKids.length) store.recordKnowledgeReads(injectedKids, { run_id: runId, job_id: jobId, team: `${opts.team ?? spec.name}:${stage.id}`, via: "spur_inject" })
        const res = await runShell(stage.run, repo, { ...opts.env, WHL_STAGE: stage.id, WHL_REPO: repo, WHL_RUN_DIR: runDir, ...(hasDag && stage.depends_on?.length ? { WHL_UPSTREAM_IDS: stage.depends_on.join(",") } : {}) }, 300_000)
        const sr: StageResult = { id: stage.id, topology: "gate", ok: res.ok, outputs: { gate: res.stdout }, reason: res.ok ? undefined : (res.stderr || res.stdout).trim() }
        stageResults.push(sr)
        allOutputs[stage.id] = summary = res.stdout
        if (!res.ok) throw new Error(`gate "${stage.id}" failed: ${sr.reason}`)
      } else if (stage.topology === "solo") {
        const w = await runWorkerAndCheck(stage.id, "solo", withPrefix(prefix, stage.brief)!, stage.check, stage.level, repo, injectedKids, stage.agent)
        stageResults.push({ id: stage.id, topology: "solo", ok: true, outputs: { solo: w.text } })
        allOutputs[stage.id] = summary = w.text
      } else if (stage.topology === "parallel") {
        const active = stage.units.filter((u) => EFFORT_RANK[u.min_effort ?? "low"] <= EFFORT_RANK[effort])
        const unitWorktrees: Record<string, { worktree: string; branch?: string }> = {}
        const preamble = withPrefix(prefix, stage.preamble)
        // Relative clock (opt-in, three seats or more): seats on one brief should cost alike. T is
        // the median landing time of the landed majority; a seat still running at inspect × T gets
        // its trail recorded, at abort × T it is stopped and rides on as a partial, not a failure
        // (receipt 2026-12-31, council diff-display-rule: 74 s, 50 s, and 838 s with zero output).
        const rd = spec.relative_deadline && active.length >= 3 ? spec.relative_deadline : undefined
        const unitRunId = (unitId: string) => `${runId}-${stage.id}-${unitId}`
        const started = new Map<string, number>()
        const landed: number[] = []
        const marks = new Map<string, string>()
        const cuts = new Map<string, string>()
        const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor((s.length - 1) / 2)] }
        const trail = (unitId: string) => {
          const h = summarizeRunHealth(store, unitRunId(unitId))
          return [h?.last_tool ?? h?.last_phase, h?.last_preview].filter(Boolean).join(" | ") || "(no activity yet)"
        }
        let tick: ReturnType<typeof setInterval> | undefined
        if (rd) tick = setInterval(() => {
          if (landed.length < Math.ceil(active.length / 2)) return
          const T = median(landed)
          const now = Date.now()
          for (const [unitId, t0] of started) {
            if (cuts.has(unitId)) continue
            const elapsed = now - t0
            const ratio = (elapsed / T).toFixed(1)
            if (elapsed >= rd.abort * T) {
              cuts.set(unitId, `cut at ${ratio} × T (T = ${Math.round(T)} ms) — last: ${trail(unitId)}`)
              cutIds.add(unitRunId(unitId))
              store.appendEvent(runId, "relative_abort", { stageId: stage.id, unitId, elapsed_ms: elapsed, t_ms: T })
              void live.get(unitRunId(unitId))?.stop()
            } else if (!marks.has(unitId) && elapsed >= rd.inspect * T) {
              marks.set(unitId, `inspected at ${ratio} × T — last: ${trail(unitId)}`)
              store.appendEvent(runId, "relative_inspect", { stageId: stage.id, unitId, elapsed_ms: elapsed, t_ms: T })
            }
          }
        }, 100)
        const outcomes = await mapPool(active, slots, async (u): Promise<{ id: string; ok: boolean; text: string; error?: string; cut?: string; inspected?: string }> => {
          const brief = preamble ? `${preamble}\n\n${u.brief}` : u.brief
          let unitCwd = repo
          if (spec.mode === "worktree") {
            const alloc = (deps.worktreeFactory ?? allocateWorktree)(repo, `${runId}-${u.id}`)
            unitCwd = alloc.cwd
            if (alloc.branch) {
              unitWorktrees[u.id] = { worktree: alloc.cwd, branch: alloc.branch }
              store.appendEvent(runId, "unit_worktree", { stageId: stage.id, unitId: u.id, worktree: alloc.cwd, branch: alloc.branch })
            }
          }
          started.set(u.id, Date.now())
          try {
            const w = await runWorkerAndCheck(stage.id, u.id, brief, stage.check, u.level ?? stage.level, unitCwd, injectedKids, u.agent ?? stage.agent)
            if (rd) landed.push(Date.now() - started.get(u.id)!)
            return { id: u.id, ok: true, text: w.text, inspected: rd ? marks.get(u.id) : undefined }
          } catch (err) {
            if (rd && cuts.has(u.id)) {
              store.updateRun(unitRunId(u.id), { summary: cuts.get(u.id)!.slice(0, 500) })
              return { id: u.id, ok: false, text: "", cut: cuts.get(u.id)! }
            }
            return { id: u.id, ok: false, text: "", error: (err as Error).message }
          }
        }).finally(() => { if (tick) clearInterval(tick) })
        const outputs: Record<string, string> = {}
        const errs: string[] = []
        const cut: string[] = []
        const late: string[] = []
        for (const o of outcomes) {
          if (o.cut) { cut.push(`[${o.id}] ${o.cut}`); continue }
          outputs[o.id] = o.text
          allOutputs[`${stage.id}.${o.id}`] = o.text
          if (!o.ok) errs.push(`${o.id}: ${o.error}`)
          else if (o.inspected) late.push(`[${o.id}] landed; ${o.inspected}`)
        }
        const ok = errs.length === 0
        summary = Object.entries(outputs).map(([k, v]) => `[${k}]\n${v}`).join("\n\n")
        const notes = [...late, ...cut.map((c) => `${c} — a partial, not a proposal: check whether the landed ones skipped what it was doing`)]
        if (notes.length) summary += `\n\n## Relative clock (T = median landing time of the landed majority)\n${notes.map((n) => `- ${n}`).join("\n")}`
        stageResults.push({ id: stage.id, topology: "parallel", ok, outputs, ...(cut.length ? { cut } : {}), ...(late.length ? { inspected: late } : {}), ...(Object.keys(unitWorktrees).length ? { worktrees: unitWorktrees } : {}), reason: ok ? undefined : errs.join("; ") })
        if (!ok) throw new Error(`parallel "${stage.id}" failed: ${errs.join("; ")}`)
      } else if (stage.topology === "exchange") {
        const sessions = new Map<string, ReturnType<typeof openWorker>>()
        let failure: unknown
        const preamble = withPrefix(prefix, stage.preamble)
        try {
          for (const m of stage.members) {
            const fullBrief = preamble ? `${preamble}\n\n${m.brief}` : m.brief
            sessions.set(m.name, openWorker(stage.id, m.name, fullBrief, m.level ?? stage.level, repo, injectedKids, m.agent ?? stage.agent))
          }
          let speaker = stage.members.find((m) => m.initiates)!
          let incoming = preamble ? `${preamble}\n\n${speaker.brief}` : speaker.brief
          const started = new Set<string>()
          const transcript: string[] = []
          const maxTurns = stage.max_turns ?? 8
          let stopped = false
          const outPath = join(runDir, `${stage.id}-exchange.txt`)
          const flush = () => writeFileSync(outPath, transcript.join("\n\n"), "utf8")
          const grade = async () => stage.check ? runShell(stage.check, repo, { ...opts.env, WHL_UNIT: speaker.name, WHL_STAGE: stage.id, WHL_REPO: repo, WHL_RUN_DIR: runDir, WHL_OUTPUT_FILE: outPath }) : { ok: false, stdout: "", stderr: "no stage check to grade with" }
          for (let turn = 0; turn < maxTurns; turn++) {
            const sess = sessions.get(speaker.name)!
            const promptText = started.has(speaker.name) || turn === 0
              ? incoming
              : `${preamble ? `${preamble}\n\n` : ""}${speaker.brief}\n\n-----\n${incoming}`
            started.add(speaker.name)
            const reply = (await sess.worker.prompt(promptText)).text
            transcript.push(`[${speaker.name}] ${reply}`)
            allOutputs[`${stage.id}.${speaker.name}`] = reply
            let directive = parseExchangeDirective(reply, stage.members.map((m) => m.name), Boolean(speaker.initiates))
            if (directive?.kind !== "stop" && speaker.initiates && /\bSTOP:/i.test(reply) && (await grade()).ok) directive = { kind: "stop", body: reply }
            if (directive?.kind === "stop") {
              stopped = true
              flush()
              let chk = stage.check ? await grade() : { ok: true, stdout: "", stderr: "" }
              if (!chk.ok) {
                store.appendEvent(runId, "check_revise", { stageId: stage.id, unitId: speaker.name, stderr: chk.stderr || chk.stdout })
                const revised = (await sess.worker.prompt(`Stage check failed. Fix and resend.\n\n${(chk.stderr || chk.stdout).slice(0, 1500)}`)).text
                transcript.push(`[${speaker.name} revised] ${revised}`)
                flush()
                chk = await grade()
                if (!chk.ok) throw new Error(`exchange check failed: ${(chk.stderr || chk.stdout).trim()}`)
              }
              break
            }
            const nextName = directive?.kind === "to"
              ? directive.target
              : stage.members.find((m) => m.name !== speaker.name)!.name
            speaker = stage.members.find((m) => m.name === nextName)!
            incoming = directive?.kind === "to" && directive.body ? directive.body : reply
          }
          summary = transcript.join("\n\n")
          if (!stopped) {
            flush()
            const chk = await grade(), reason = `exchange "${stage.id}" reached max_turns (${maxTurns}) without STOP: ${(chk.stderr || chk.stdout).trim()}`
            if (!chk.ok) {
              stageResults.push({ id: stage.id, topology: "exchange", ok: false, outputs: { transcript: summary }, reason })
              throw new Error(reason)
            }
          }
          stageResults.push({ id: stage.id, topology: "exchange", ok: true, outputs: { transcript: summary } })
        } catch (err) { failure = err; throw err } finally {
          await Promise.all([...sessions.values()].map(async (s) => { await s.worker.stop().catch(() => {}); s.settle(failure) }))
        }
      }
      if (hasDag) {
        stageSummaries.set(stage.id, summary)
        const knowledgeId = `k-${randomBytes(4).toString("hex")}`
        stageKnowledgeIds.set(stage.id, knowledgeId)
        store.publishKnowledge({ id: knowledgeId, repo, topic: `spur:${spec.name}:${stage.id}`, files: [], body: summary.slice(0, 8000), job_id: jobId, run_id: stageLastRunId.get(stage.id) ?? runId, author: stage.id, scope: "job" })
        store.appendEvent(runId, "stage_done", { id: stage.id, knowledge_id: knowledgeId })
      } else {
        store.appendEvent(runId, "stage_done", { id: stage.id })
      }
    }
    if (!hasDag) {
      for (const stage of spec.stages) await executeStage(stage)
    } else {
      const done = new Set<string>(), running = new Map<string, Promise<void>>(), remaining = new Map(spec.stages.map((s) => [s.id, s]))
      let firstError: Error | null = null
      while (remaining.size > 0 || running.size > 0) {
        if (!firstError) {
          for (const [id, st] of remaining) {
            if (running.size >= slots) break
            if (!(st.depends_on ?? []).every((d) => done.has(d))) continue
            remaining.delete(id)
            running.set(id, executeStage(st).then(() => { done.add(id) }).catch((e) => { firstError ??= e as Error }).finally(() => { running.delete(id) }))
          }
        }
        if (!running.size) break
        await Promise.race(running.values())
      }
      if (firstError) throw firstError
    }
    store.updateRun(runId, { status: "done", summary: `spur ${spec.name} done (${stageResults.length} stages)` })
    return { ok: true, runId, jobId, status: "done", effort, modelsUsed: [...modelsUsed], stages: stageResults, outputs: allOutputs }
  } catch (err) {
    const reason = (err as Error).message
    store.appendEvent(runId, "error", { reason })
    store.updateRun(runId, { status: "failed", summary: reason.slice(0, 500) })
    return { ok: false, runId, jobId, status: "failed", effort, modelsUsed: [...modelsUsed], stages: stageResults, outputs: allOutputs, reason }
  } finally {
    if (ownedRunDir) rmSync(runDir, { recursive: true, force: true })
  }
}
