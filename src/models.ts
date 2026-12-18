import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { parse as parseToml } from "smol-toml"
import type { AgentRuntime, LiveSession, PromptResult, StartSessionOpts } from "./runtime.ts"
import type { EffortLevel } from "./store.ts"

export const LEVELS = ["thinking", "simple"] as const
export type Level = (typeof LEVELS)[number]
export type ModelLadders = Record<string, Record<Level, string[]>>
export type LadderWorker = { used: string[]; sessionId: string; prompt(text: string): Promise<PromptResult>; stop(): Promise<void> }

export const modelsPath = () => process.env.WHL_MODELS ?? join(homedir(), ".config", "whl", "models.toml")

export function modelRefusal(where: string): string {
  return `${where}: whl refuses direct model ids — name a level instead (thinking | simple); the ladders live in ${modelsPath()} (see: whl models)`
}

export function refuseDirectModels(value: unknown, where = "spec"): void {
  for (const [key, child] of Object.entries((value ?? {}) as object)) {
    if (key === "model" || key === "fallback_models") throw new Error(modelRefusal(`${where}.${key}`))
    if (child && typeof child === "object") refuseDirectModels(child, `${where}.${key}`)
  }
}

export function asLevel(value: unknown, where: string): Level | undefined {
  if (value === undefined) return undefined
  if (!LEVELS.includes(value as Level)) throw new Error(modelRefusal(where))
  return value as Level
}

export const defaultLevel = (effort: EffortLevel): Level => (effort === "low" ? "simple" : "thinking")

export function parseModelsToml(tomlText: string, source = modelsPath()): ModelLadders {
  const raw = parseToml(tomlText) as Record<string, unknown>
  for (const key of Object.keys(raw)) {
    if (key !== "agents") throw new Error(`${source}: unknown section "${key}" — only [agents.<name>] tables live here`)
  }
  const agents = (raw.agents ?? {}) as Record<string, Record<string, unknown>>
  if (!Object.keys(agents).length) throw new Error(`${source}: no [agents.<name>] table — nothing can run`)
  const ladders: ModelLadders = {}
  for (const [agent, table] of Object.entries(agents)) {
    for (const key of Object.keys(table)) {
      if (!LEVELS.includes(key as Level)) throw new Error(`${source}: [agents.${agent}] has no "${key}" level — a level is ${LEVELS.join(" | ")}`)
    }
    for (const level of LEVELS) {
      const order = table[level]
      if (!Array.isArray(order) || !order.length || order.some((m) => typeof m !== "string" || !m.trim())) {
        throw new Error(`${source}: [agents.${agent}] ${level} must be a non-empty array of model ids, first choice first`)
      }
      ;(ladders[agent] ??= { thinking: [], simple: [] })[level] = order as string[]
    }
  }
  return ladders
}

export function loadModels(path = modelsPath()): ModelLadders {
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch {
    throw new Error(`${path}: not found — whl refuses to pick a model on its own. Create it, one table per agent:\n  [agents.opencode]\n  thinking = ["provider/model", "provider/next-model"]\n  simple = ["provider/small-model"]\nor point WHL_MODELS at an existing file.`)
  }
  return parseModelsToml(text, path)
}

export function agentLadders(agent: string): Record<Level, string[]> {
  const ladders = loadModels()
  if (!ladders[agent]) throw new Error(`${modelsPath()}: no [agents.${agent}] table for agent "${agent}" — add one, or use an agent that has it: ${Object.keys(ladders).join(", ")}`)
  return ladders[agent]
}

export function ladderWorker(runtime: AgentRuntime, opts: Omit<StartSessionOpts, "model">, ladder: string[], level: Level): LadderWorker {
  let next = 0
  let lastErr: Error | undefined
  let current: { sess: LiveSession; model: string } | undefined
  let restarted = false
  const used: string[] = []
  const exhausted = (err: Error) => new Error(`all ${ladder.length} ${level} models failed for ${opts.agent} (${ladder.join(" > ")}): ${err.message} — see: whl models`)
  const open = async () => {
    while (next < ladder.length) {
      const model = ladder[next++]
      try {
        const sess = await runtime.start({ ...opts, model })
        used.push(model)
        opts.onEvent?.("model", { model, level, sessionId: sess.sessionId })
        return { sess, model }
      } catch (err) {
        lastErr = err as Error
        opts.onEvent?.("model_fallback", { model, error: lastErr.message })
      }
    }
    throw exhausted(lastErr ?? new Error("empty ladder"))
  }
  return {
    used,
    get sessionId() { return current?.sess.sessionId ?? "" },
    async prompt(text: string) {
      for (;;) {
        current ??= await open()
        const { sess, model } = current
        try {
          const res = await sess.prompt(restarted && !text.includes(opts.brief) ? `${opts.brief}\n\n-----\n${text}` : text)
          restarted = false
          return res
        } catch (err) {
          await sess.stop().catch(() => {})
          current = undefined
          restarted = true
          opts.onEvent?.("model_fallback", { model, error: (err as Error).message })
          if (next >= ladder.length) throw exhausted(err as Error)
        }
      }
    },
    async stop() {
      const sess = current?.sess
      current = undefined
      await sess?.stop().catch(() => {})
    },
  }
}
