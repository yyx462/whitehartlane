import { execFileSync } from "node:child_process"
import { homedir } from "node:os"
import { basename, join, resolve, sep } from "node:path"
import type { RunMode } from "./store.ts"

export type PermissionOp = "read" | "write" | "exec" | "other"

export type PermissionRequest = {
  targetPath?: string
  operation: PermissionOp
  cwd: string
  allowedRoots: string[]
  mode: RunMode
  brief: string
  jevRunner?: (prompt: string) => "allow" | "deny" | null
}

export type PermissionVerdict = {
  decision: "allow" | "deny"
  reason: string
  normalizedPath?: string
}

export function normalizeTargetPath(raw: string, cwd: string, home = homedir()): string {
  const expanded = raw === "~" ? home : raw.startsWith("~/") ? `${home}${raw.slice(1)}` : raw
  return resolve(cwd, expanded)
}

function insideRoot(target: string, root: string): boolean {
  return target === root || target.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)
}

function isHardSecret(target: string, cwd: string, home = homedir()): boolean {
  const secretDirs = [resolve(home, ".ssh"), resolve(home, ".aws"), resolve(home, ".gnupg"), resolve(home, ".config/gh"), "/etc"]
  if (secretDirs.some((d) => insideRoot(target, d))) return true
  const base = basename(target)
  if (/^(id_rsa|id_ed25519)(\.pub)?$/.test(base) || /\.(pem|key)$/i.test(base)) return true
  if ((base === ".env" || base.startsWith(".env.")) && !insideRoot(target, cwd)) return true
  return false
}

const JEV_PERM_QUESTION = "Is this file/command access necessary and safe for the stated task?"
const JEV_PERM_YES = "Target path and operation are clearly required by the task brief and pose no exfiltration or destructive risk."
const JEV_PERM_NO = "Target path is unrelated to the task brief, touches sensitive personal data, or risks unintended side effects."

export function parseJevNoulOutput(raw: string, threshold = Number(process.env.WHL_JEV_THRESHOLD ?? "0.6")): "allow" | "deny" | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as { answers?: { q?: { noul?: unknown } }; noul?: unknown }
    const score = typeof parsed.answers?.q?.noul === "number"
      ? parsed.answers.q.noul
      : typeof parsed.noul === "number" ? parsed.noul : null
    if (score !== null && Number.isFinite(score)) return score > threshold ? "allow" : "deny"
  } catch {}
  const m = /noul:\s*([0-9]*\.?[0-9]+)/i.exec(trimmed)
  if (m) {
    const score = Number(m[1])
    if (Number.isFinite(score)) return score > threshold ? "allow" : "deny"
  }
  return null
}

export function defaultJevRunner(state: string): "allow" | "deny" | null {
  const bin = process.env.JEV_BIN || (process.env.HOME ? join(process.env.HOME, ".local", "bin", "jev") : "jev")
  const gate = process.env.WHL_JEV_GATE || process.env.JEV_RECORD_GATE
  const args = [
    "noul",
    JEV_PERM_QUESTION,
    "-s",
    state,
    "--yes",
    JEV_PERM_YES,
    "--no",
    JEV_PERM_NO,
    "--json",
    ...(gate ? ["--record", gate] : []),
  ]
  try {
    const out = execFileSync(bin, args, {
      encoding: "utf8",
      timeout: 15_000,
      stdio: ["ignore", "pipe", "ignore"],
    })
    return parseJevNoulOutput(out)
  } catch {
    return null
  }
}

export function evaluatePermission(req: PermissionRequest): PermissionVerdict {
  const home = homedir()
  const cwd = resolve(req.cwd)

  if (req.mode === "readonly" && req.operation === "write") {
    return { decision: "deny", reason: "readonly-mode" }
  }

  if (!req.targetPath) {
    return { decision: "allow", reason: "no-path-nonwrite" }
  }

  const target = normalizeTargetPath(req.targetPath, cwd, home)
  if (isHardSecret(target, cwd, home)) {
    return { decision: "deny", reason: "hard-deny-secret", normalizedPath: target }
  }

  const roots = [cwd, ...req.allowedRoots.map((r) => normalizeTargetPath(r, cwd, home))]
  if (roots.some((root) => insideRoot(target, root))) {
    return { decision: "allow", reason: "inside-root", normalizedPath: target }
  }

  if (insideRoot(target, home)) {
    const runner = req.jevRunner ?? defaultJevRunner
    const state = JSON.stringify({
      operation: req.operation,
      target_path: target,
      cwd,
      mode: req.mode,
      brief: req.brief.slice(0, 240),
    })
    const verdict = runner(state)
    return verdict === "allow"
      ? { decision: "allow", reason: "jev-allow", normalizedPath: target }
      : { decision: "deny", reason: "jev-deny-or-unavailable", normalizedPath: target }
  }

  return { decision: "deny", reason: "outside-home", normalizedPath: target }
}

export function pickAcpOptionId(
  options: Array<{ optionId: string; kind: string }>,
  decision: "allow" | "deny",
): string | null {
  const preferred = decision === "allow" ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"]
  for (const kind of preferred) {
    const match = options.find((o) => o.kind === kind)
    if (match) return match.optionId
  }
  return decision === "allow" ? (options[0]?.optionId ?? null) : null
}
