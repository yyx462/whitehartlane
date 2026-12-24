import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { parse as parseToml } from "smol-toml"
import { agentLadders, asLevel, defaultLevel, ladderWorker, refuseDirectModels, type Level } from "./models.ts"
import { createRuntime, type AgentRuntime, type StartSessionOpts } from "./runtime.ts"
import type { EffortLevel, RunMode, Store } from "./store.ts"
import { allocateWorktree, type WorktreeAllocation } from "./worktree.ts"

export type SpurUnit = { id: string; brief: string; level?: Level; min_effort?: EffortLevel }
export type SpurMember = { name: string; brief: string; initiates?: boolean; level?: Level }
export type SpurStage =
  | { id: string; topology: "gate"; run: string; check?: string }
  | { id: string; topology: "solo"; brief: string; check?: string; level?: Level }
  | { id: string; topology: "parallel"; preamble?: string; units: SpurUnit[]; check?: string; level?: Level }
  | { id: string; topology: "exchange"; preamble?: string; max_turns?: number; members: SpurMember[]; check?: string; level?: Level }

export type SpurSpec = {
  name: string
  agent: string
  level?: Level
  effort: EffortLevel
  max_rounds: number
  slots: number
  deadline_s: number
  mode: RunMode
  roots: string[]
  command?: string[]
  stages: SpurStage[]
}

export type SpurRunOpts = {
  repo: string
  level?: Level
  effort?: EffortLevel
  max_rounds?: number
  slots?: number
  deadline_s?: number
  env?: Record<string, string>
  runDir?: string
  runKind?: string
  team?: string
}

export type StageResult = { id: string; topology: string; ok: boolean; outputs: Record<string, string>; worktrees?: Record<string, { worktree: string; branch?: string }>; reason?: string }
export type SpurResult = {
  ok: boolean
  runId: string
  status: "done" | "failed"
  effort: EffortLevel
  modelsUsed: string[]
  stages: StageResult[]
  outputs: Record<string, string>
  reason?: string
}

export type SpurDeps = {
  runtimeFactory?: (opts: Pick<StartSessionOpts, "agent" | "show">) => AgentRuntime
  worktreeFactory?: (repo: string, runId: string) => WorktreeAllocation
  jevRunner?: (prompt: string) => "allow" | "deny" | null
}

const EFFORT_RANK: Record<EffortLevel, number> = { low: 1, medium: 2, high: 3 }
const ALLOWED_TOP = new Set(["name", "agent", "level", "effort", "max_rounds", "slots", "deadline_s", "mode", "roots", "command"])
const ALLOWED_STAGE = new Set(["id", "topology", "run", "brief", "preamble", "units", "members", "max_turns", "check", "level"])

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
    if (st.topology === "gate") {
      if (typeof st.run !== "string" || !st.run) throw new Error(`${source} stage ${st.id}: gate requires "run"`)
      return { id: st.id, topology: "gate", run: st.run, check: st.check as string | undefined }
    }
    if (st.topology === "solo") {
      if (typeof st.brief !== "string" || !st.brief) throw new Error(`${source} stage ${st.id}: solo requires "brief"`)
      return { id: st.id, topology: "solo", brief: st.brief, check: st.check as string | undefined }
    }
    if (st.topology === "parallel") {
      if (!Array.isArray(st.units) || st.units.length === 0) throw new Error(`${source} stage ${st.id}: parallel requires non-empty "units"`)
      return { id: st.id, topology: "parallel", preamble: st.preamble as string | undefined, units: st.units as SpurUnit[], check: st.check as string | undefined }
    }
    if (st.topology === "exchange") {
      const members = st.members as SpurMember[] | undefined
      if (!Array.isArray(members) || members.length < 2) throw new Error(`${source} stage ${st.id}: exchange requires >= 2 members`)
      if (members.filter((m) => m.initiates).length !== 1) throw new Error(`${source} stage ${st.id}: exchange requires exactly 1 initiates=true member`)
      return { id: st.id, topology: "exchange", preamble: st.preamble as string | undefined, max_turns: st.max_turns as number | undefined, members, check: st.check as string | undefined }
    }
    throw new Error(`${source} stage ${st.id}: invalid topology "${String(st.topology)}"`)
  })

  return {
    name: hdr.name.trim(),
    agent: (hdr.agent as string) ?? "opencode",
    level: asLevel(hdr.level, `${source} [spur].level`),
    effort: ((hdr.effort as EffortLevel) ?? "medium"),
    max_rounds: (hdr.max_rounds as number) ?? 2,
    slots: (hdr.slots as number) ?? 3,
    deadline_s: (hdr.deadline_s as number) ?? 600,
    mode: ((hdr.mode as RunMode) ?? "readonly"),
    roots: (hdr.roots as string[]) ?? [],
    command: hdr.command as string[] | undefined,
    stages,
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
  const repo = resolve(opts.repo)
  const effort: EffortLevel = opts.effort ?? spec.effort
  const slots = Math.max(1, opts.slots ?? spec.slots)
  const deadlineMs = Math.max(1000, (opts.deadline_s ?? spec.deadline_s) * 1000)
  let ladders: Record<Level, string[]>
  const runLevel = asLevel(opts.level, "--level") ?? asLevel(spec.level, "[spur].level") ?? defaultLevel(effort)

  const runId = `r-${randomBytes(4).toString("hex")}`
  const ownedRunDir = !opts.runDir
  const runDir = opts.runDir ?? join(tmpdir(), `whl-spur-${runId}`)
  mkdirSync(runDir, { recursive: true })
  store.createRun({ id: runId, kind: opts.runKind ?? "spur", team: opts.team ?? spec.name, agent: spec.agent, cwd: repo, status: "running" })

  const runtime = (deps.runtimeFactory ?? createRuntime)({ agent: spec.agent, show: false })
  const stageResults: StageResult[] = []
  const allOutputs: Record<string, string> = {}
  const modelsUsed = new Set<string>()

  const openWorker = (stageId: string, unitId: string, brief: string, pin?: Level, unitCwd = repo) => {
    const level = asLevel(pin, `${stageId}.${unitId}: level`) ?? runLevel
    const id = `${runId}-${stageId}${unitId === "solo" ? "" : `-${unitId}`}`
    store.createRun({ id, kind: "spur-unit", team: `${opts.team ?? spec.name}:${stageId}${unitId === "solo" ? "" : `:${unitId}`}`, agent: spec.agent, cwd: unitCwd, worktree: unitCwd !== repo ? unitCwd : undefined, status: "running" })
    const worker = ladderWorker(runtime, {
      agent: spec.agent, cwd: unitCwd, mode: spec.mode, allowedRoots: spec.roots,
      brief, command: spec.command, deadlineMs, jevRunner: deps.jevRunner,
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
    }, ladders[level], level)
    return { worker, settle: (err?: unknown) => store.updateRun(id, { status: err ? "failed" : "done", summary: (err ? (err as Error).message : `${stageId}.${unitId} done`).slice(0, 500) }) }
  }

  const runWorkerAndCheck = async (stageId: string, unitId: string, brief: string, check?: string, level?: Level, unitCwd = repo) => {
    const { worker, settle } = openWorker(stageId, unitId, brief, level, unitCwd)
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
      await worker.stop()
    }
  }

  try {
    ladders = agentLadders(spec.agent)
    for (const stage of spec.stages) {
      store.appendEvent(runId, "stage_start", { id: stage.id, topology: stage.topology })
      if (stage.topology === "gate") {
        const res = await runShell(stage.run, repo, { ...opts.env, WHL_STAGE: stage.id, WHL_REPO: repo, WHL_RUN_DIR: runDir }, 300_000)
        const sr: StageResult = { id: stage.id, topology: "gate", ok: res.ok, outputs: { gate: res.stdout }, reason: res.ok ? undefined : (res.stderr || res.stdout).trim() }
        stageResults.push(sr)
        allOutputs[stage.id] = res.stdout
        if (!res.ok) throw new Error(`gate "${stage.id}" failed: ${sr.reason}`)
      } else if (stage.topology === "solo") {
        const w = await runWorkerAndCheck(stage.id, "solo", stage.brief, stage.check, stage.level)
        stageResults.push({ id: stage.id, topology: "solo", ok: true, outputs: { solo: w.text } })
        allOutputs[stage.id] = w.text
      } else if (stage.topology === "parallel") {
        const active = stage.units.filter((u) => EFFORT_RANK[u.min_effort ?? "low"] <= EFFORT_RANK[effort])
        const unitWorktrees: Record<string, { worktree: string; branch?: string }> = {}
        const outcomes = await mapPool(active, slots, async (u) => {
          const brief = stage.preamble ? `${stage.preamble}\n\n${u.brief}` : u.brief
          let unitCwd = repo
          if (spec.mode === "worktree") {
            const alloc = (deps.worktreeFactory ?? allocateWorktree)(repo, `${runId}-${u.id}`)
            unitCwd = alloc.cwd
            if (alloc.branch) {
              unitWorktrees[u.id] = { worktree: alloc.cwd, branch: alloc.branch }
              store.appendEvent(runId, "unit_worktree", { stageId: stage.id, unitId: u.id, worktree: alloc.cwd, branch: alloc.branch })
            }
          }
          try {
            const w = await runWorkerAndCheck(stage.id, u.id, brief, stage.check, u.level ?? stage.level, unitCwd)
            return { id: u.id, ok: true, text: w.text }
          } catch (err) {
            return { id: u.id, ok: false, text: "", error: (err as Error).message }
          }
        })
        const outputs: Record<string, string> = {}
        const errs: string[] = []
        for (const o of outcomes) {
          outputs[o.id] = o.text
          allOutputs[`${stage.id}.${o.id}`] = o.text
          if (!o.ok) errs.push(`${o.id}: ${o.error}`)
        }
        const ok = errs.length === 0
        stageResults.push({ id: stage.id, topology: "parallel", ok, outputs, ...(Object.keys(unitWorktrees).length ? { worktrees: unitWorktrees } : {}), reason: ok ? undefined : errs.join("; ") })
        if (!ok) throw new Error(`parallel "${stage.id}" failed: ${errs.join("; ")}`)
      } else if (stage.topology === "exchange") {
        const sessions = new Map<string, ReturnType<typeof openWorker>>()
        let failure: unknown
        try {
          for (const m of stage.members) {
            const fullBrief = stage.preamble ? `${stage.preamble}\n\n${m.brief}` : m.brief
            sessions.set(m.name, openWorker(stage.id, m.name, fullBrief, m.level ?? stage.level))
          }
          let speaker = stage.members.find((m) => m.initiates)!
          let incoming = stage.preamble ? `${stage.preamble}\n\n${speaker.brief}` : speaker.brief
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
              : `${stage.preamble ? `${stage.preamble}\n\n` : ""}${speaker.brief}\n\n-----\n${incoming}`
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
          if (!stopped) {
            flush()
            const chk = await grade(), reason = `exchange "${stage.id}" reached max_turns (${maxTurns}) without STOP: ${(chk.stderr || chk.stdout).trim()}`
            if (!chk.ok) {
              stageResults.push({ id: stage.id, topology: "exchange", ok: false, outputs: { transcript: transcript.join("\n\n") }, reason })
              throw new Error(reason)
            }
          }
          stageResults.push({ id: stage.id, topology: "exchange", ok: true, outputs: { transcript: transcript.join("\n\n") } })
        } catch (err) { failure = err; throw err } finally {
          await Promise.all([...sessions.values()].map(async (s) => { await s.worker.stop().catch(() => {}); s.settle(failure) }))
        }
      }
      store.appendEvent(runId, "stage_done", { id: stage.id })
    }
    store.updateRun(runId, { status: "done", summary: `spur ${spec.name} done (${stageResults.length} stages)` })
    return { ok: true, runId, status: "done", effort, modelsUsed: [...modelsUsed], stages: stageResults, outputs: allOutputs }
  } catch (err) {
    const reason = (err as Error).message
    store.appendEvent(runId, "error", { reason })
    store.updateRun(runId, { status: "failed", summary: reason.slice(0, 500) })
    return { ok: false, runId, status: "failed", effort, modelsUsed: [...modelsUsed], stages: stageResults, outputs: allOutputs, reason }
  } finally {
    if (ownedRunDir) rmSync(runDir, { recursive: true, force: true })
  }
}
