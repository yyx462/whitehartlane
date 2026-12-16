import { execFileSync } from "node:child_process"
import { homedir } from "node:os"
import { basename, resolve, sep } from "node:path"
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

export function defaultJevRunner(prompt: string): "allow" | "deny" | null {
  const bin = process.env.JEV_BIN || "/Users/sagebot/.local/bin/jev"
  try {
    const out = execFileSync(bin, ["noul", "--prompt", prompt], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim().toLowerCase()
    if (out.startsWith("yes") || out.startsWith("allow")) return "allow"
    if (out.startsWith("no") || out.startsWith("deny")) return "deny"
    return null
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
    const prompt = `Allow ${req.operation} on ${target} for task: ${req.brief.slice(0, 240)}`
    const verdict = runner(prompt)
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
  return options[0]?.optionId ?? null
}
