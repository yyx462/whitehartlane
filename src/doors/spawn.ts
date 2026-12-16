// src/doors/spawn.ts — the universal agent-to-agent task door (`whl spawn`).
//
// Lets ANY caller (Antigravity, Claude Code, Codex, OpenCode, Pi, or a
// human/script — inside or outside herdr) spawn any supported agent kind
// on a bounded task, riding the real WhiteHartLane Rail, ledger, trace,
// and wake.json receipt.
//
// Two delivery paths:
//  - `--from <tool>:<session-id>`: classic async levy wake (returns immediately)
//  - `--wait`: foreground wait on the durable `wake.json` receipt so any
//    agent harness's tracked background shell wakes the caller on exit
//  - `--unattended`: explicit fire-and-forget opt-in
import { randomBytes } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, watch, writeFileSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import { readChildWake, type ChildWake } from "../adapters/levy.ts"
import { isShowMode, SHOW_MODES, type ShowMode } from "../adapters/hc-host.ts"
import { homeRoot, loadJob, pidAlive, type JobRecord, type SpawnerPointer } from "../adapters/store.ts"
import { isWorkerKind, WORKER_KINDS, type WorkerKind } from "./hooks.ts"
import { spawnerFromArgs } from "./run.ts"

const DELIVERABLE_SAFE = /^[A-Za-z0-9._-]+$/

export const DEFAULT_SPAWN_MODEL = "zhipuai-coding-plan/glm-5.3-flash"
const GLM_DEFAULT_AGENTS = new Set<WorkerKind>(["opencode", "pi"])

export function parseDurationSeconds(raw: string): number | null {
  const trimmed = raw.trim()
  const m = /^(\d+)(s|m|h)?$/i.exec(trimmed)
  if (!m) return null
  const n = Number(m[1])
  if (!Number.isInteger(n) || n <= 0) return null
  const unit = (m[2] ?? "s").toLowerCase()
  const mult = unit === "h" ? 3600 : unit === "m" ? 60 : 1
  return n * mult
}

export function slugifyTaskName(raw: string): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24)
    .replace(/-+$/, "")
  return slug && /^[a-z]/.test(slug) ? slug : `t-${slug || "task"}`
}

export type SpawnArgs = {
  agent: WorkerKind
  task: string
  cwd: string
  name?: string
  model?: string
  deliverable: string
  deadlineS?: number
  extraRoots: string[]
  show?: ShowMode
  runtime?: "hc" | "herdr"
  spawner: SpawnerPointer | null
  wait: boolean
  unattended: boolean
  verbose: boolean
  json: boolean
}

export type ParseSpawnResult = { ok: true; value: SpawnArgs } | { ok: false; why: string }

function takeFlag(args: string[], flag: string): { present: boolean; value?: string; consumed: Set<number> } {
  const idx = args.indexOf(flag)
  if (idx === -1) return { present: false, consumed: new Set() }
  const val = args[idx + 1]
  const consumed = new Set<number>([idx])
  if (val !== undefined && !val.startsWith("-")) consumed.add(idx + 1)
  return { present: true, value: val !== undefined && !val.startsWith("-") ? val : undefined, consumed }
}

function takeMultiFlag(args: string[], flag: string): { values: string[]; consumed: Set<number>; missing: boolean } {
  const values: string[] = []
  const consumed = new Set<number>()
  let missing = false
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== flag) continue
    consumed.add(i)
    const next = args[i + 1]
    if (next === undefined || next.startsWith("-")) {
      missing = true
    } else {
      values.push(next)
      consumed.add(i + 1)
      i++
    }
  }
  return { values, consumed, missing }
}

export function parseSpawnArgs(
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): ParseSpawnResult {
  const agentFlag = takeFlag(args, "--agent")
  const kindFlag = takeFlag(args, "--kind")
  const rawAgent = agentFlag.value ?? kindFlag.value
  if (!rawAgent) {
    return {
      ok: false,
      why: `spawn: --agent <kind> is required (one of: ${WORKER_KINDS.join(", ")})`,
    }
  }
  if (!isWorkerKind(rawAgent)) {
    return {
      ok: false,
      why: `spawn: unsupported --agent "${rawAgent}" (supported: ${WORKER_KINDS.join(", ")})`,
    }
  }

  const taskFlag = takeFlag(args, "--task")
  if (!taskFlag.value) {
    return { ok: false, why: "spawn: --task <prompt-or-@file> is required" }
  }
  let task = taskFlag.value
  if (task.startsWith("@")) {
    const file = resolve(opts.cwd ?? process.cwd(), task.slice(1))
    if (!existsSync(file)) {
      return { ok: false, why: `spawn: task file not found: ${file}` }
    }
    task = readFileSync(file, "utf8").trim()
  }
  if (!task.trim()) {
    return { ok: false, why: "spawn: --task must be non-empty" }
  }

  const cwdFlag = takeFlag(args, "--cwd")
  if (cwdFlag.present && !cwdFlag.value) {
    return { ok: false, why: "spawn: --cwd requires a directory path" }
  }
  const cwd = resolve(opts.cwd ?? process.cwd(), cwdFlag.value ?? ".")
  if (!existsSync(cwd)) {
    return { ok: false, why: `spawn: --cwd does not exist: ${cwd}` }
  }

  const nameFlag = takeFlag(args, "--name")
  if (nameFlag.present && !nameFlag.value) {
    return { ok: false, why: "spawn: --name requires a non-empty value" }
  }

  const modelFlag = takeFlag(args, "--model")
  if (modelFlag.present && !modelFlag.value) {
    return { ok: false, why: "spawn: --model requires provider/model (e.g. openai/gpt-5)" }
  }
  if (modelFlag.value && !/^[^/\s]+\/[^/\s]+$/.test(modelFlag.value)) {
    return { ok: false, why: `spawn: --model must be provider/model: ${modelFlag.value}` }
  }

  const delivFlag = takeFlag(args, "--deliverable")
  if (delivFlag.present && !delivFlag.value) {
    return { ok: false, why: "spawn: --deliverable requires a filename (e.g. result.md)" }
  }
  const deliverable = delivFlag.value ?? "result.md"
  if (!DELIVERABLE_SAFE.test(deliverable) || deliverable === "." || deliverable === "..") {
    return {
      ok: false,
      why: `spawn: --deliverable must be a simple filename without path separators: ${deliverable}`,
    }
  }

  const timeoutFlag = takeFlag(args, "--timeout")
  let deadlineS: number | undefined
  if (timeoutFlag.present) {
    if (!timeoutFlag.value) {
      return { ok: false, why: "spawn: --timeout requires a duration (e.g. 15m, 900s)" }
    }
    const parsed = parseDurationSeconds(timeoutFlag.value)
    if (parsed === null) {
      return { ok: false, why: `spawn: --timeout must be a positive duration like 30s, 15m, or 2h: ${timeoutFlag.value}` }
    }
    deadlineS = parsed
  }

  const rootsFlag = takeMultiFlag(args, "--root")
  if (rootsFlag.missing) {
    return { ok: false, why: "spawn: --root requires a directory path" }
  }

  const showFlag = takeFlag(args, "--show")
  let show: ShowMode | undefined
  if (showFlag.present) {
    if (!showFlag.value || !isShowMode(showFlag.value)) {
      return { ok: false, why: `spawn: --show must be one of ${SHOW_MODES.join(", ")}: ${showFlag.value ?? ""}` }
    }
    show = showFlag.value
  }

  const runtimeFlag = takeFlag(args, "--runtime")
  let runtime: "hc" | "herdr" | undefined
  if (runtimeFlag.present) {
    if (runtimeFlag.value !== "hc" && runtimeFlag.value !== "herdr") {
      return { ok: false, why: `spawn: --runtime must be hc or herdr: ${runtimeFlag.value ?? ""}` }
    }
    runtime = runtimeFlag.value
  }

  const fromIdx = args.indexOf("--from")
  const spawner = spawnerFromArgs(args, opts.env ?? process.env)
  if (fromIdx !== -1 && !spawner) {
    return { ok: false, why: "spawn: --from wants <tool>:<session-id>, e.g. --from opencode:ses_01abc" }
  }

  const wait = args.includes("--wait")
  const unattended = args.includes("--unattended")
  const verbose = args.includes("--verbose")
  const json = args.includes("--json")

  if (!spawner && !wait && !unattended) {
    return {
      ok: false,
      why:
        "spawn: no wake consumer — pass --wait (block until wake.json lands; works from any agent's background shell), --from <tool>:<session-id> (async levy wake), or --unattended (fire-and-forget)",
    }
  }

  const model = modelFlag.value ?? (GLM_DEFAULT_AGENTS.has(rawAgent) ? DEFAULT_SPAWN_MODEL : undefined)
  return {
    ok: true,
    value: {
      agent: rawAgent,
      task,
      cwd,
      ...(nameFlag.value ? { name: nameFlag.value } : {}),
      ...(model ? { model } : {}),
      deliverable,
      ...(deadlineS !== undefined ? { deadlineS } : {}),
      extraRoots: rootsFlag.values.map((r) => resolve(cwd, r)),
      ...(show ? { show } : {}),
      ...(runtime ? { runtime } : {}),
      spawner,
      wait,
      unattended,
      verbose,
      json,
    },
  }
}

export type MaterializedProgram = {
  dir: string
  id: string
  name: string
  deliverable: string
}

function escapeTomlString(s: string): string {
  return JSON.stringify(s)
}

function shSingleQuote(s: string): string {
  return `'${s.replaceAll("'", "'\\''")}'`
}

// Materialize a self-contained solo WhiteHartLane program for a single
// spawned agent task under <rootDir>/<id>/ so concurrent spawns never
// collide on a shared program directory or pollute the target repo.
export function materializeTaskProgram(
  spec: {
    agent: WorkerKind
    task: string
    cwd: string
    name?: string
    model?: string
    deliverable?: string
    deadlineS?: number
    extraRoots?: string[]
  },
  opts: { rootDir?: string; id?: string } = {},
): MaterializedProgram {
  const short = opts.id ?? randomBytes(4).toString("hex")
  const slug = slugifyTaskName(spec.name ?? basename(spec.cwd))
  const id = `spawn-${slug}-${short}`
  const name = spec.name ? slugifyTaskName(spec.name) : `${slug}-${short}`
  const deliverable = spec.deliverable ?? "result.md"
  const rootDir = opts.rootDir ?? join(homeRoot(), "spawns")
  const dir = join(rootDir, id)
  mkdirSync(join(dir, "hooks"), { recursive: true })

  const brief = [
    `Target workspace: ${spec.cwd}`,
    `Deliverable: write your final answer/report to \`${deliverable}\` in your current working directory.`,
    "",
    "Task:",
    spec.task,
    "",
    `When finished, make sure \`${deliverable}\` is written and non-empty in your current working directory.`,
  ].join("\n")

  const wfLines = [
    "[workflow]",
    `name = ${escapeTomlString(name)}`,
    `spur_id = ${escapeTomlString(id)}`,
    `worker_kind = ${escapeTomlString(spec.agent)}`,
    "slots = 1",
    "canary = false",
    'settle_mode = "status-first"',
  ]
  if (spec.model) wfLines.push(`model = ${escapeTomlString(spec.model)}`)
  if (spec.deadlineS !== undefined) wfLines.push(`deadline_s = ${spec.deadlineS}`)
  wfLines.push(
    "",
    "[layout]",
    'tab = "new"',
    "",
    "[hooks]",
    'grade = "bash hooks/grade.sh"',
    'counts = "default"',
    "",
    "[[stage]]",
    'id = "task"',
    'topology = "solo"',
    `brief = ${escapeTomlString(brief)}`,
    "grade = true",
    "",
    "[report]",
    'where = "units/"',
    "",
  )
  writeFileSync(join(dir, "workflow.toml"), wfLines.join("\n"))

  const gradeScript = [
    "#!/usr/bin/env bash",
    "set -uo pipefail",
    'id="${1:?unit id}"',
    `if [ -s "units/$id/"${shSingleQuote(deliverable)} ]; then`,
    "  printf 'found\\n'",
    "  exit 0",
    "fi",
    "printf 'missing\\n'",
    "exit 1",
    "",
  ].join("\n")
  const gradePath = join(dir, "hooks", "grade.sh")
  writeFileSync(gradePath, gradeScript)
  chmodSync(gradePath, 0o755)

  const contract = [
    "[[contract.deliverables]]",
    'name = "task-result"',
    `path = ${escapeTomlString(`units/task/${deliverable}`)}`,
    'kind = "md"',
    "",
  ].join("\n")
  writeFileSync(join(dir, "contract.toml"), contract)

  const roots = [...new Set([resolve(spec.cwd), ...(spec.extraRoots ?? []).map((r) => resolve(r))])]
  writeFileSync(join(dir, "roots.txt"), roots.join("\n") + "\n")

  return { dir, id, name, deliverable }
}

export type WaitOutcome = {
  ok: boolean
  outcome: string
  jid: string
  dir: string
  wake?: ChildWake | null
  report?: Record<string, unknown> | null
  deliverablePath?: string | null
  why?: string
}

function readJsonOrNull(path: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
  } catch {
    return null
  }
}

function findDeliverable(jobDir: string, deliverable: string): string | null {
  const direct = join(jobDir, "units", "task", deliverable)
  if (existsSync(direct)) return direct
  return null
}

// Foreground wake receiver for `--wait`: watches `job.dir` for the
// durable `wake.json` receipt written by the orchestrator at finish,
// abort, or orphan. Also watches job state + orchestrator PID so a
// crashed runner never hangs the caller forever.
export async function waitForJob(
  job: Pick<JobRecord, "id" | "sid" | "dir" | "pid">,
  opts: {
    deliverable?: string
    timeoutMs?: number
    pollMs?: number
    deadGraceMs?: number
  } = {},
): Promise<WaitOutcome> {
  const deliverable = opts.deliverable ?? "result.md"
  const pollMs = opts.pollMs ?? 250
  const deadGraceMs = opts.deadGraceMs ?? 1_000
  const deadline = opts.timeoutMs ? Date.now() + opts.timeoutMs : null
  let pidDeadSince: number | null = null

  const check = (): WaitOutcome | null => {
    const wake = readChildWake(job.dir)
    if (wake) {
      const report = readJsonOrNull(join(job.dir, "report.json"))
      const deliverablePath = findDeliverable(job.dir, deliverable)
      return {
        ok: wake.outcome === "done",
        outcome: wake.outcome,
        jid: job.id,
        dir: job.dir,
        wake,
        report,
        deliverablePath,
      }
    }
    const fresh = loadJob(job.sid, job.id)
    const pid = fresh?.pid ?? job.pid
    const runnerAlive = pid !== undefined && pidAlive(pid)
    // Pause never writes wake.json (INV-6); terminal states write wake.json
    // right after flipping state, so wait while the orchestrator is still
    // alive to avoid racing the wake.json write.
    if (fresh && fresh.state !== "running" && (fresh.state === "paused" || !runnerAlive)) {
      const lateWake = readChildWake(job.dir)
      const report = readJsonOrNull(join(job.dir, "report.json"))
      const deliverablePath = findDeliverable(job.dir, deliverable)
      const outcome = lateWake?.outcome ?? (fresh.state === "retired" ? "done" : fresh.state)
      return {
        ok: outcome === "done",
        outcome,
        jid: job.id,
        dir: job.dir,
        wake: lateWake,
        report,
        deliverablePath,
      }
    }
    if (pid !== undefined && !runnerAlive) {
      if (pidDeadSince === null) pidDeadSince = Date.now()
      else if (Date.now() - pidDeadSince >= deadGraceMs) {
        return {
          ok: false,
          outcome: "orphaned",
          jid: job.id,
          dir: job.dir,
          wake: null,
          report: readJsonOrNull(join(job.dir, "report.json")),
          deliverablePath: findDeliverable(job.dir, deliverable),
          why: `orchestrator pid ${pid} exited without writing wake.json`,
        }
      }
    }
    if (deadline !== null && Date.now() >= deadline) {
      return {
        ok: false,
        outcome: "timeout",
        jid: job.id,
        dir: job.dir,
        wake: null,
        report: readJsonOrNull(join(job.dir, "report.json")),
        deliverablePath: findDeliverable(job.dir, deliverable),
        why: `timed out after ${opts.timeoutMs}ms waiting for ${job.id}`,
      }
    }
    return null
  }

  const immediate = check()
  if (immediate) return immediate

  return await new Promise<WaitOutcome>((resolveWait) => {
    let settled = false
    let watcher: ReturnType<typeof watch> | null = null
    let interval: ReturnType<typeof setInterval> | null = null

    const finish = (out: WaitOutcome) => {
      if (settled) return
      settled = true
      if (interval) clearInterval(interval)
      try {
        watcher?.close()
      } catch {}
      resolveWait(out)
    }

    const probe = () => {
      const out = check()
      if (out) finish(out)
    }

    try {
      watcher = watch(job.dir, probe)
    } catch {
      // interval is the backstop
    }
    interval = setInterval(probe, pollMs)
  })
}
