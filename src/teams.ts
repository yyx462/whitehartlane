import { existsSync, readdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { parse as parseToml } from "smol-toml"
import { asLevel, refuseDirectModels, type Level } from "./models.ts"
import { baseAgent, isValidAgent, VALID_AGENTS } from "./runtime.ts"
import type { EffortLevel, RunMode, Store, TeamRecord } from "./store.ts"

const VALID_NAME = /^[a-z][a-z0-9_-]{0,31}$/
const VALID_EFFORT = new Set(["low", "medium", "high"])
const ALLOWED_KEYS = new Set([
  "name", "description", "agent", "level", "effort", "max_rounds",
  "skills", "roots", "mode", "spur", "command", "disabled",
])

function asStringArray(val: unknown, field: string, source: string): string[] {
  if (val === undefined) return []
  if (!Array.isArray(val) || val.some((x) => typeof x !== "string")) {
    throw new Error(`${source}: "${field}" must be an array of strings`)
  }
  return val
}

export function parseTeamCard(tomlText: string, sourcePath: string): Omit<TeamRecord, "updated_at"> {
  const raw = parseToml(tomlText) as Record<string, unknown>
  refuseDirectModels(raw, sourcePath)
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_KEYS.has(key)) throw new Error(`${sourcePath}: unknown field "${key}"`)
  }
  if (typeof raw.name !== "string" || !VALID_NAME.test(raw.name)) {
    throw new Error(`${sourcePath}: "name" must match ${VALID_NAME}`)
  }
  if (typeof raw.description !== "string" || !raw.description.trim()) {
    throw new Error(`${sourcePath}: "description" must be a non-empty string`)
  }
  if (typeof raw.agent !== "string" || !isValidAgent(raw.agent)) {
    throw new Error(`${sourcePath}: "agent" must be one of ${[...VALID_AGENTS].join(", ")} (optional :profile)`)
  }
  if (raw.effort !== undefined && (typeof raw.effort !== "string" || !VALID_EFFORT.has(raw.effort))) {
    throw new Error(`${sourcePath}: "effort" must be "low", "medium", or "high"`)
  }
  if (raw.max_rounds !== undefined && (typeof raw.max_rounds !== "number" || !Number.isInteger(raw.max_rounds) || raw.max_rounds < 1)) {
    throw new Error(`${sourcePath}: "max_rounds" must be a positive integer`)
  }
  const mode = (raw.mode ?? "readonly") as string
  if (mode !== "readonly" && mode !== "worktree") {
    throw new Error(`${sourcePath}: "mode" must be "readonly" or "worktree"`)
  }
  if (raw.spur !== undefined && typeof raw.spur !== "string") {
    throw new Error(`${sourcePath}: "spur" must be a string`)
  }
  if (raw.disabled !== undefined && typeof raw.disabled !== "boolean") {
    throw new Error(`${sourcePath}: "disabled" must be a boolean`)
  }
  const command = raw.command !== undefined ? asStringArray(raw.command, "command", sourcePath) : undefined
  if (command && baseAgent(raw.agent) !== "custom") {
    throw new Error(`${sourcePath}: "command" is only allowed when agent = "custom"`)
  }
  if (baseAgent(raw.agent) === "custom" && (!command || command.length === 0)) {
    throw new Error(`${sourcePath}: agent = "custom" requires a non-empty "command" array`)
  }

  return {
    name: raw.name,
    kind: "static",
    description: raw.description.trim(),
    agent: raw.agent,
    level: asLevel(raw.level, `${sourcePath}: "level"`),
    effort: raw.effort as EffortLevel | undefined,
    max_rounds: raw.max_rounds as number | undefined,
    skills: asStringArray(raw.skills, "skills", sourcePath),
    roots: asStringArray(raw.roots, "roots", sourcePath),
    mode: mode as RunMode,
    spur_path: raw.spur as string | undefined,
    accepts_followup: false,
    disabled: raw.disabled as boolean | undefined,
    command,
  }
}

export function defaultTeamDirs(cwd = process.cwd()): string[] {
  if (process.env.WHL_TEAMS_DIR) return process.env.WHL_TEAMS_DIR.split(":").filter(Boolean)
  return [join(homedir(), ".config", "whl", "teams"), join(cwd, ".whl", "teams")]
}

export function loadTeamCards(dirs = defaultTeamDirs()): Omit<TeamRecord, "updated_at">[] {
  const byName = new Map<string, Omit<TeamRecord, "updated_at">>()
  for (const dir of dirs) {
    if (!existsSync(dir)) continue
    for (const file of readdirSync(dir).sort()) {
      if (!file.endsWith(".toml")) continue
      const full = join(dir, file)
      const card = parseTeamCard(readFileSync(full, "utf8"), full)
      byName.set(card.name, card)
    }
  }
  return [...byName.values()]
}

export function syncStaticTeams(store: Store, dirs = defaultTeamDirs()): Omit<TeamRecord, "updated_at">[] {
  const cards = loadTeamCards(dirs)
  for (const card of cards) store.upsertTeam(card)
  return cards
}
