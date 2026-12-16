// adapters/hc-host.ts — AgentHost for Herdr Core (`hc`) + Herdr.app.
//
// Replaces legacy `herdr` + `shep` when running inside Herdr.app
// (`HC_TERMINAL_ID` set or `AGENTIC_OS_RUNTIME=hc`):
//   - `hc run --bg --json --parent <master>` spawns the worker in
//     herdr-core and automatically nests it under its master terminal
//     in Herdr.app's sidebar (`sub_agents`).
//   - `herdr-app do terminal.keep / pane.swap / pane.rename / pane.focus`
//     optionally places the live worker pane on the left/right/down/tab
//     with an unmistakable `↳ [<agent>] <name>` title and hands focus
//     right back to the master pane.
//   - `hc get / send / wait / kill / rm` drive status, prompts, and
//     clean teardown without legacy `herdr` or `shep`.
import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { defaultRunner, type RunnerResult } from "../doors/runners.ts"
import type { AgentHost, AgentStatus, HostInhabitSpec, UsageRow } from "../ports/agent-host.ts"
import type { CmdResult } from "../ports/transport.ts"
import { modelIn, splitModel, writeOpencodeModel, writeOpencodeModelSettings, writePiSettings } from "./store.ts"
import { opencodeUsageOf } from "./transcripts.ts"

export const SHOW_MODES = ["left", "right", "down", "tab", "sidebar"] as const
export type ShowMode = (typeof SHOW_MODES)[number]

export function isShowMode(value: string): value is ShowMode {
  return (SHOW_MODES as readonly string[]).includes(value)
}

// hc --name accepts 1..32 chars of [a-z0-9_-]
export function hcTerminalName(label: string): string {
  const clean = label.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32)
  return clean || "whl-worker"
}

export function parseHcStatus(stdout: string): AgentStatus {
  try {
    const parsed = JSON.parse(stdout) as {
      status?: unknown
      state?: unknown
    }
    const statusObj =
      parsed.status && typeof parsed.status === "object"
        ? (parsed.status as { state?: unknown })
        : null
    const raw =
      typeof statusObj?.state === "string"
        ? statusObj.state
        : typeof parsed.status === "string"
          ? parsed.status
          : ""
    if (raw === "working" || raw === "running" || raw === "busy") return "working"
    if (raw === "blocked" || raw === "waiting" || raw === "approval") return "blocked"
    if (raw === "idle" || raw === "done" || raw === "exited" || raw === "finished") return "idle"
    // herdr-core reports status: null on live terminals when the agent is
    // sitting idle at its prompt (neither working nor blocked).
    if (parsed.status === null && parsed.state === "live") return "idle"
    if (parsed.state === "finished" || parsed.state === "exited") return "idle"
    return "unknown"
  } catch {
    return "unknown"
  }
}

export function isTrustPrompt(stdout: string): boolean {
  try {
    const parsed = JSON.parse(stdout) as { status?: { state?: unknown; msg?: unknown } | null }
    const st = parsed.status
    if (!st || typeof st !== "object") return false
    return st.state === "blocked" && typeof st.msg === "string" && /trust/i.test(st.msg)
  } catch {
    return false
  }
}

export function parseHcTerminalId(stdout: string, fallback: string): string {
  try {
    const parsed = JSON.parse(stdout) as { address?: unknown; id?: unknown; terminal?: unknown; terminal_id?: unknown }
    for (const candidate of [parsed.address, parsed.id, parsed.terminal, parsed.terminal_id]) {
      if (typeof candidate === "string" && candidate.length > 0) return candidate
    }
  } catch {
    // plain text or partial output: fall back to hc name
  }
  return fallback
}

function sandboxModelOf(cwd: string): string | undefined {
  let d = cwd
  for (let i = 0; i < 8; i++) {
    const probe = join(d, "opencode.json")
    if (existsSync(probe)) {
      try {
        const m = JSON.parse(readFileSync(probe, "utf8")).model
        if (typeof m === "string" && m.length > 0) return m
      } catch {
        // unreadable config: keep climbing
      }
    }
    const up = dirname(d)
    if (up === d) break
    d = up
  }
  return undefined
}

export function buildHcAgentArgv(spec: HostInhabitSpec): { ok: true; argv: string[] } | { ok: false; why: string } {
  if (spec.kind === "pi") {
    if (spec.temperature !== undefined) {
      return { ok: false, why: `temperature ${spec.temperature}: pi carries no temperature key — refusing spawn` }
    }
    const argv = ["pi"]
    if (spec.model) {
      writePiSettings(spec.cwd, spec.model)
      const { provider, id } = splitModel(spec.model)
      argv.push("--provider", provider, "--model", id)
    }
    if (spec.resumeSession) argv.push("--session", spec.resumeSession)
    return { ok: true, argv }
  }
  if (spec.kind === "opencode") {
    if (spec.model) writeOpencodeModel(spec.cwd, spec.model)
    if (spec.temperature !== undefined) {
      const m = spec.model ?? sandboxModelOf(spec.cwd) ?? modelIn(spec.cwd)
      if (!m) {
        return { ok: false, why: `temperature ${spec.temperature}: no model to pin against — refusing spawn` }
      }
      if (!spec.model) writeOpencodeModel(spec.cwd, m)
      writeOpencodeModelSettings(spec.cwd, m, { temperature: spec.temperature })
    }
    const argv = ["opencode"]
    if (spec.resumeSession) argv.push("--session", spec.resumeSession)
    return { ok: true, argv }
  }
  if (spec.temperature !== undefined) {
    return { ok: false, why: `temperature ${spec.temperature}: ${spec.kind} carries no temperature key — refusing spawn` }
  }
  const argv = [spec.kind]
  // hc manual: Codex must run with --no-daemon or its commands execute outside hc
  if (spec.kind === "codex") argv.push("--no-daemon")
  if (spec.model) {
    const modelArg = spec.model.includes("/") ? splitModel(spec.model).id : spec.model
    argv.push("--model", modelArg)
  }
  if (spec.resumeSession) {
    if (spec.kind === "claude" || spec.kind === "grok") argv.push("--resume", spec.resumeSession)
    else if (spec.kind === "agy") argv.push("--conversation", spec.resumeSession)
    else argv.push("--session", spec.resumeSession)
  }
  return { ok: true, argv }
}

export type HcHostOpts = {
  hcRun?: (args: string[]) => RunnerResult
  appRun?: (args: string[]) => RunnerResult
  masterTerminal?: string
  show?: ShowMode
  jobId?: string
  log?: (msg: string) => void
}

export class HcHost implements AgentHost {
  private readonly hcRun: (args: string[]) => RunnerResult
  private readonly appRun: (args: string[]) => RunnerResult
  private readonly masterTerminal: string | undefined
  private readonly show: ShowMode
  private readonly jobId: string | undefined
  private readonly log: (msg: string) => void
  private readonly tidOf = new Map<string, string>()
  private readonly sentAtOf = new Map<string, number>()

  constructor(opts: HcHostOpts = {}) {
    this.hcRun = opts.hcRun ?? defaultRunner("hc")
    this.appRun = opts.appRun ?? defaultRunner("herdr-app")
    this.masterTerminal = opts.masterTerminal ?? process.env.HC_TERMINAL_ID
    const envShow = process.env.AGENTIC_OS_SHOW
    this.show = opts.show ?? (envShow && isShowMode(envShow) ? envShow : "sidebar")
    this.jobId = opts.jobId ?? process.env.AGENTIC_OS_JID
    this.log = opts.log ?? (() => {})
  }

  private targetFor(label: string): string {
    return this.tidOf.get(label) ?? hcTerminalName(label)
  }

  terminalIdOf(label: string): string | undefined {
    return this.tidOf.get(label)
  }

  readScreen(label: string): string {
    const r = this.hcRun(["read", this.targetFor(label)])
    return r.status === 0 ? r.stdout : ""
  }

  sendKeys(label: string, ...keys: string[]): CmdResult {
    const r = this.hcRun(["keys", this.targetFor(label), ...keys])
    if (r.status === 0) this.sentAtOf.delete(label)
    return { status: r.status, stdout: r.stdout, stderr: "" }
  }

  private placeInApp(tid: string, kind: string, displayName: string): void {
    if (this.show === "sidebar") return
    const paneTitle = `↳ [${kind}] ${displayName}`
    const place = this.show === "left" ? "right" : this.show
    if (this.masterTerminal && this.show !== "tab") {
      this.appRun(["do", "pane.focus", "--terminal", this.masterTerminal])
    }
    let kept = this.appRun(["do", "terminal.keep", "--terminal", tid, "--place", place])
    if (kept.status !== 0) {
      // Herdr.app syncs new terminals from herdr-core asynchronously — one brief retry
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400)
      kept = this.appRun(["do", "terminal.keep", "--terminal", tid, "--place", place])
    }
    if (kept.status !== 0) {
      this.log(`herdr-app terminal.keep failed for ${tid} (rc=${kept.status}) — staying in sidebar`)
      return
    }
    let paneId: string | undefined
    try {
      const parsed = JSON.parse(kept.stdout) as { pane?: unknown }
      if (typeof parsed.pane === "string" && parsed.pane.length > 0) paneId = parsed.pane
    } catch {
      // omit --pane and act on focused pane
    }
    if (this.show === "left") {
      this.appRun(paneId ? ["do", "pane.swap", "--pane", paneId, "--direction", "left"] : ["do", "pane.swap", "--direction", "left"])
    }
    this.appRun(paneId ? ["do", "pane.rename", "--pane", paneId, "--name", paneTitle] : ["do", "pane.rename", "--name", paneTitle])
    if (this.masterTerminal && this.show !== "tab") {
      this.appRun(["do", "pane.focus", "--terminal", this.masterTerminal])
    }
  }

  inhabit(label: string, _pane: string, spec: HostInhabitSpec): boolean {
    const built = buildHcAgentArgv(spec)
    if (!built.ok) {
      this.log(`${label}: ${built.why}`)
      return false
    }
    const name = hcTerminalName(label)
    const runArgs = [
      "run",
      "--bg",
      "--json",
      "--name",
      name,
      "--cwd",
      spec.cwd,
      "--outlive-parent",
      "--no-notify",
      "--label",
      "whl_role=worker",
      "--label",
      `whl_agent=${spec.kind}`,
    ]
    if (this.jobId) runArgs.push("--label", `whl_job=${this.jobId}`)
    if (this.masterTerminal) {
      runArgs.push("--parent", this.masterTerminal, "--label", `whl_master=${this.masterTerminal}`)
    }
    runArgs.push("--", ...built.argv)

    const started = this.hcRun(runArgs)
    if (started.status !== 0) {
      this.log(`hc run failed for ${label} (rc=${started.status})`)
      return false
    }
    const tid = parseHcTerminalId(started.stdout, name)
    this.tidOf.set(label, tid)

    // Wait briefly for interactive readiness (and Herdr.app sync) before
    // placing the pane and sending the brief.
    this.hcRun(["wait", tid, "--timeout", "10"])
    this.placeInApp(tid, spec.kind, label.replace(/^w-/, ""))

    // New unit sandboxes (e.g. units/task) often trigger a first-run
    // "Trust this folder?" prompt in agy/claude. Accept it with enter
    // (never esc, which declines trust and exits the CLI).
    const probe = this.hcRun(["get", "--json", tid])
    if (probe.status === 0 && isTrustPrompt(probe.stdout)) {
      this.hcRun(["keys", tid, "enter"])
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500)
      this.hcRun(["wait", tid, "--timeout", "10"])
    }

    if (!spec.hold) {
      const brief = readFileSync(spec.briefPath, "utf8")
      let sent = this.hcRun(["send", tid, brief])
      if (sent.status === 9) {
        const retryProbe = this.hcRun(["get", "--json", tid])
        if (retryProbe.status === 0 && isTrustPrompt(retryProbe.stdout)) {
          this.hcRun(["keys", tid, "enter"])
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500)
          sent = this.hcRun(["send", tid, brief])
        } else {
          // Non-trust startup notice (e.g. mode banner): send with --force
          sent = this.hcRun(["send", "--force", tid, brief])
        }
      }
      if (sent.status !== 0) {
        this.log(`hc send brief failed for ${label} (rc=${sent.status}) — cleaning up terminal ${tid}`)
        this.retire(label)
        return false
      }
      this.sentAtOf.set(label, Date.now())
    }
    return true
  }

  prompt(label: string, text: string): CmdResult {
    const r = this.hcRun(["send", this.targetFor(label), text])
    if (r.status === 0) this.sentAtOf.set(label, Date.now())
    return { status: r.status, stdout: r.stdout, stderr: "" }
  }

  status(label: string): AgentStatus {
    const r = this.hcRun(["get", "--json", this.targetFor(label)])
    if (r.status !== 0) return "unknown"
    const st = parseHcStatus(r.stdout)
    // Right after `hc send`, the agent takes ~1-2s to flip from idle to working.
    // Report "working" during that brief grace window so penJudge does not fire
    // a premature reprompt 150ms after brief delivery.
    const sentAt = this.sentAtOf.get(label)
    if (st === "idle" && sentAt !== undefined && Date.now() - sentAt < 3_000) {
      return "working"
    }
    return st
  }

  alive(label: string): boolean {
    const r = this.hcRun(["get", "--json", this.targetFor(label)])
    return r.status === 0
  }

  retire(label: string): void {
    const target = this.targetFor(label)
    this.hcRun(["kill", target])
    this.hcRun(["rm", target])
    this.tidOf.delete(label)
  }

  usageOf(cwd: string, sinceMs: number): UsageRow | null {
    return opencodeUsageOf(cwd, sinceMs)
  }
}
