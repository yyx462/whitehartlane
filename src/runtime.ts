import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { join } from "node:path"
import { Readable, Writable } from "node:stream"
import * as acp from "@agentclientprotocol/sdk"
import { evaluatePermission, normalizeTargetPath, pickAcpOptionId, type PermissionOp } from "./permissions.ts"
import type { RunMode } from "./store.ts"

export type StartSessionOpts = {
  agent: string
  cwd: string
  model?: string
  mode: RunMode
  allowedRoots: string[]
  brief: string
  resumeSessionId?: string
  forkSessionId?: string
  show?: boolean
  keep?: boolean
  command?: string[]
  env?: Record<string, string>
  deadlineMs?: number
  onEvent?: (kind: string, payload: unknown) => void
  jevRunner?: (prompt: string) => "allow" | "deny" | null
  hcRunner?: (args: string[]) => string
}

export type PromptResult = {
  text: string
  stopReason: string
}

export type SessionMode = "fork" | "load" | "new"

const DEADLINE_CAP = 4

export interface LiveSession {
  sessionId: string
  sessionMode: SessionMode
  pid?: number
  agentCapabilities?: Record<string, unknown>
  prompt(text: string): Promise<PromptResult>
  stop(): Promise<void>
}

export interface AgentRuntime {
  start(opts: StartSessionOpts): Promise<LiveSession>
}

export const VALID_AGENTS = new Set(["opencode", "claude", "codex", "gemini", "pi", "grok", "agy", "custom"])
const PROFILE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/
export const baseAgent = (agent: string): string => agent.split(":", 1)[0]
export const isValidAgent = (agent: string): boolean => {
  const i = agent.indexOf(":")
  return i === -1 ? VALID_AGENTS.has(agent) : VALID_AGENTS.has(agent.slice(0, i)) && PROFILE_RE.test(agent.slice(i + 1))
}

function defaultAcpCommand(agent: string, custom?: string[]): string[] {
  const harness = baseAgent(agent)
  if (harness === "custom" && custom?.length) return custom
  switch (harness) {
    case "opencode": return ["opencode", "acp"]
    case "claude": return ["claude-agent-acp"]
    case "codex": return ["codex-acp"]
    case "agy": return ["agy", "acp"]
    case "grok": return ["grok", "agent", "stdio"]
    case "gemini": return ["gemini", "--experimental-acp"]
    default: throw new Error(`No ACP adapter configured for agent "${agent}"`)
  }
}

function toPermissionOp(kind?: string | null): PermissionOp {
  if (kind === "read" || kind === "search") return "read"
  if (kind === "edit" || kind === "delete" || kind === "move") return "write"
  if (kind === "execute") return "exec"
  return "other"
}

function extractTargetPath(toolCall: acp.ToolCallUpdate): string | undefined {
  const locPath = toolCall.locations?.[0]?.path
  if (typeof locPath === "string" && locPath) return locPath
  const raw = toolCall.rawInput as Record<string, unknown> | undefined
  for (const key of ["path", "file", "filePath", "target", "cwd"]) {
    if (typeof raw?.[key] === "string" && raw[key]) return raw[key] as string
  }
  return undefined
}

async function killChild(child: ChildProcess): Promise<void> {
  try { child.stdin?.destroy() } catch {}
  try { child.stdout?.destroy() } catch {}
  try { child.stderr?.destroy() } catch {}
  if (child.exitCode !== null || child.signalCode !== null || child.killed) return
  child.kill("SIGTERM")
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL") } catch {}
      resolve()
    }, 1500)
    child.once("exit", () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

export const acpRuntime: AgentRuntime = {
  async start(opts: StartSessionOpts): Promise<LiveSession> {
    const cmd = defaultAcpCommand(opts.agent, opts.command)
    const child = spawn(cmd[0], cmd.slice(1), {
      cwd: opts.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: opts.env ? { ...process.env, ...opts.env } : process.env,
    })
    let stderrBuf = ""
    child.stderr?.on("data", (d: Buffer) => { stderrBuf = (stderrBuf + d.toString("utf8")).slice(-2000) })

    let textChunks: string[] = []
    let toolLog: string[] = []
    let lastPreview = ""
    let lastChunkEvAt = 0
    let onAgentUpdate: (() => void) | undefined
    const partialTail = () => {
      const bits: string[] = []
      if (toolLog.length) bits.push(`tools(${toolLog.length}): ${toolLog.slice(-6).join(", ")}`)
      const tail = (textChunks.join("") || lastPreview).replace(/\s+/g, " ").trim().slice(-240)
      if (tail) bits.push(`tail: ${tail}`)
      return bits.length ? ` [partial: ${bits.join(" | ")}]` : ""
    }
    const client: acp.Client = {
      async extNotification() {},
      async requestPermission(params) {
        const targetPath = extractTargetPath(params.toolCall)
        const operation = toPermissionOp(params.toolCall.kind)
        const verdict = evaluatePermission({
          targetPath,
          operation,
          cwd: opts.cwd,
          allowedRoots: opts.allowedRoots,
          mode: opts.mode,
          brief: opts.brief,
          jevRunner: opts.jevRunner,
        })
        opts.onEvent?.("permission", {
          title: params.toolCall.title,
          operation,
          targetPath: verdict.normalizedPath ?? targetPath,
          decision: verdict.decision,
          reason: verdict.reason,
        })
        const optionId = pickAcpOptionId(params.options, verdict.decision)
        return optionId
          ? { outcome: { outcome: "selected", optionId } }
          : { outcome: { outcome: "cancelled" } }
      },
      async sessionUpdate(params) {
        const u = params.update as Record<string, unknown>
        const kind = String(u.sessionUpdate ?? "")
        const content = u.content as { type?: string; text?: string } | undefined
        if (kind === "agent_message_chunk" && content?.type === "text" && content.text) {
          textChunks.push(content.text)
          lastPreview = (lastPreview + content.text).slice(-160)
        } else if (kind === "agent_thought_chunk" && content?.type === "text" && content.text) {
          lastPreview = (lastPreview + content.text).slice(-160)
        }
        onAgentUpdate?.()
        if (kind === "tool_call" || kind === "tool_call_update") {
          const title = typeof u.title === "string" ? u.title.slice(0, 120) : undefined
          const toolKind = typeof u.kind === "string" ? u.kind : undefined
          const status = typeof u.status === "string" ? u.status : undefined
          if (kind === "tool_call" && (title || toolKind)) toolLog.push(title || toolKind!)
          opts.onEvent?.("session_update", { kind, ...(title ? { title } : {}), ...(toolKind ? { toolKind } : {}), ...(status ? { status } : {}) })
        } else if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
          const now = Date.now()
          if (now - lastChunkEvAt >= 2000) {
            lastChunkEvAt = now
            const preview = lastPreview.replace(/\s+/g, " ").trim().slice(-140)
            opts.onEvent?.("session_update", { kind, ...(preview ? { preview } : {}) })
          }
        } else {
          opts.onEvent?.("session_update", { kind })
        }
      },
    }

    const stream = acp.ndJsonStream(
      Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>,
    )
    const conn = new acp.ClientSideConnection(() => client, stream)

    try {
      const init = await conn.initialize({
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      })
      const caps = (init.agentCapabilities ?? {}) as Record<string, unknown>
      opts.onEvent?.("init", { ...caps, pid: child.pid })

      let sessionId: string
      let sessionMode: SessionMode
      const targetId = opts.forkSessionId ?? opts.resumeSessionId
      if (opts.forkSessionId && init.agentCapabilities?.sessionCapabilities?.fork) {
        const forked = await conn.unstable_forkSession({ sessionId: opts.forkSessionId, cwd: opts.cwd, mcpServers: [] })
        sessionId = forked.sessionId
        sessionMode = "fork"
      } else if (targetId && init.agentCapabilities?.loadSession) {
        await conn.loadSession({ sessionId: targetId, cwd: opts.cwd, mcpServers: [] })
        sessionId = targetId
        sessionMode = "load"
      } else {
        const created = await conn.newSession({ cwd: opts.cwd, mcpServers: [] })
        sessionId = created.sessionId
        sessionMode = "new"
      }
      if (opts.model) {
        const isNotFound = (e: unknown) =>
          (e as { code?: number })?.code === -32601 || /method not found/i.test(e instanceof Error ? e.message : String((e as { message?: string })?.message ?? e))
        try {
          await conn.setSessionConfigOption({ sessionId, configId: "model", value: opts.model })
        } catch (err) {
          if (!isNotFound(err)) throw err
          try {
            await conn.unstable_setSessionModel({ sessionId, modelId: opts.model })
          } catch (err2) {
            if (!isNotFound(err2)) throw err2
            throw new Error(`cannot set model "${opts.model}": this agent has neither session/set_config_option nor session/set_model`)
          }
        }
      }

      return {
        sessionId,
        sessionMode,
        pid: child.pid,
        agentCapabilities: caps,
        async prompt(text: string): Promise<PromptResult> {
          textChunks = []
          toolLog = []
          lastPreview = ""
          lastChunkEvAt = 0
          const silenceMs = opts.deadlineMs ?? 600_000
          const capMs = silenceMs * DEADLINE_CAP
          const capAt = Date.now() + capMs
          let timer: ReturnType<typeof setTimeout> | undefined
          let onExit: ((code: number | null, sig: NodeJS.Signals | null) => void) | undefined
          try {
            const res = await Promise.race([
              conn.prompt({ sessionId, prompt: [{ type: "text", text }] }),
              new Promise<never>((_, reject) => {
                onExit = (code, sig) => reject(new Error(`ACP agent exited (${sig ?? code ?? "unknown"})${partialTail()}`))
                child.once("exit", onExit)
                const cut = () => {
                  void conn.cancel({ sessionId }).catch(() => {})
                  const base = Date.now() >= capAt
                    ? `ACP prompt timed out at the ${capMs}ms hard cap`
                    : `ACP prompt timed out after ${silenceMs}ms of silence`
                  reject(new Error(`${base}${partialTail()}`))
                }
                onAgentUpdate = () => {
                  if (timer) clearTimeout(timer)
                  timer = setTimeout(cut, Math.min(silenceMs, capAt - Date.now()))
                }
                onAgentUpdate()
              }),
            ])
            if (res.stopReason !== "end_turn") throw new Error(`ACP prompt ended with stopReason "${res.stopReason}"${partialTail()}`)
            return { text: textChunks.join(""), stopReason: res.stopReason }
          } finally {
            onAgentUpdate = undefined
            if (timer) clearTimeout(timer)
            if (onExit) child.off("exit", onExit)
          }
        },
        async stop() {
          await killChild(child)
        },
      }
    } catch (err) {
      await killChild(child)
      const detail = stderrBuf.trim() ? ` (${stderrBuf.trim()})` : ""
      throw new Error(`ACP start failed for ${opts.agent}: ${(err as Error).message}${detail}`)
    }
  },
}

function createDefaultHcRunner(timeoutMs: number): (args: string[]) => string {
  const bin = process.env.HC_BIN || (process.env.HOME ? join(process.env.HOME, ".local", "bin", "hc") : "hc")
  return (args: string[]) => execFileSync(bin, args, { encoding: "utf8", timeout: timeoutMs })
}

export function buildOpencodeConfig(
  opts: Pick<StartSessionOpts, "cwd" | "model" | "mode" | "allowedRoots">,
): Record<string, unknown> {
  const permission: Record<string, unknown> = {}
  if (opts.mode === "readonly") {
    permission.edit = "deny"
  }
  const externalDir: Record<string, "allow" | "deny"> = { "*": "deny" }
  for (const root of [opts.cwd, ...opts.allowedRoots]) {
    const normalized = normalizeTargetPath(root, opts.cwd)
    const glob = normalized === "/" ? "/**" : `${normalized.replace(/\/+$/, "")}/**`
    externalDir[glob] = "allow"
  }
  permission.external_directory = externalDir

  const config: Record<string, unknown> = { permission }
  if (opts.model) config.model = opts.model
  return config
}

export function buildHcArgv(
  opts: Pick<StartSessionOpts, "agent" | "cwd" | "model" | "mode" | "allowedRoots" | "command">,
): string[] {
  const harness = baseAgent(opts.agent)
  if (harness === "custom" && opts.command?.length) {
    return [...opts.command]
  }
  if (harness === "opencode") {
    const config = buildOpencodeConfig(opts)
    return ["env", `OPENCODE_CONFIG_CONTENT=${JSON.stringify(config)}`, "opencode", "--standalone"]
  }
  if (harness === "pi") {
    const argv = ["pi"]
    if (opts.model) {
      const slash = opts.model.indexOf("/")
      if (slash > 0 && slash < opts.model.length - 1) {
        argv.push("--provider", opts.model.slice(0, slash), "--model", opts.model.slice(slash + 1))
      } else {
        argv.push("--model", opts.model)
      }
    }
    return argv
  }
  if (harness === "claude" || harness === "codex" || harness === "gemini" || harness === "agy" || harness === "grok") {
    return opts.model ? [harness, "--model", opts.model] : [harness]
  }
  return [harness]
}

export const hcRuntime: AgentRuntime = {
  async start(opts: StartSessionOpts): Promise<LiveSession> {
    const deadlineMs = opts.deadlineMs ?? 600_000
    const timeoutSec = Math.max(1, Math.ceil(deadlineMs / 1000))
    const run = opts.hcRunner ?? createDefaultHcRunner(deadlineMs + 10_000)
    const baseArgv = buildHcArgv(opts)
    const envPairs = Object.entries(opts.env ?? {}).map(([k, v]) => `${k}=${v}`)
    const argv = envPairs.length
      ? (baseArgv[0] === "env" ? ["env", ...envPairs, ...baseArgv.slice(1)] : ["env", ...envPairs, ...baseArgv])
      : baseArgv
    if (opts.model && baseAgent(opts.agent) === "custom") throw new Error(`cannot set model "${opts.model}": a custom command runs as written under --show / --keep`)
    const raw = run(["run", "--bg", "--json", "--cwd", opts.cwd, "--", ...argv])
    let tid = ""
    try {
      const parsed = JSON.parse(raw) as { id?: string; terminal_id?: string; address?: string }
      tid = parsed.id ?? parsed.terminal_id ?? parsed.address ?? raw.trim()
    } catch {
      tid = raw.trim()
    }
    if (!tid) throw new Error("hc run returned empty terminal id")

    try {
      run(["wait", tid, "--timeout", String(Math.min(timeoutSec, 60))])
    } catch (err) {
      try { run(["kill", tid]) } catch {}
      throw err
    }

    return {
      sessionId: tid,
      sessionMode: "new",
      async prompt(text: string): Promise<PromptResult> {
        run(["send", "--wait", "--timeout", String(timeoutSec), tid, text])
        const out = run(["read", "--lines", "100", tid])
        opts.onEvent?.("hc_turn", { tid })
        return { text: out.trim(), stopReason: "end_turn" }
      },
      async stop() {
        if (opts.keep) return
        try { run(["kill", tid]) } catch {}
      },
    }
  },
}

export function createRuntime(opts: Pick<StartSessionOpts, "agent" | "show" | "keep">): AgentRuntime {
  if (opts.show || opts.keep || baseAgent(opts.agent) === "pi") return hcRuntime
  return acpRuntime
}
