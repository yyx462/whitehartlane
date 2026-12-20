import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import type { RunRecord, Store } from "./store.ts"

export type WorktreeAllocation = {
  cwd: string
  branch?: string
  kind?: "gwt" | "git"
  note?: string
}

export type WorktreeDiffResult = {
  ok: boolean
  runId?: string
  worktree?: string
  branch?: string
  base?: string
  stat?: string
  patch?: string
  untracked?: string[]
  reason?: string
}

export type ReapResult = {
  ok: boolean
  runId?: string
  worktree?: string
  branch?: string
  status: "reaped" | "already_gone" | "skipped" | "failed"
  reason?: string
}

export type ReapAllResult = {
  ok: boolean
  reaped: ReapResult[]
  skipped: ReapResult[]
  failed: ReapResult[]
}

function runGit(cwd: string, args: string[], timeout = 20_000): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()
}

function gwtBin(): string {
  return process.env.GWT_BIN || (process.env.HOME ? join(process.env.HOME, ".local", "bin", "gwt") : "gwt")
}

function detectGitBase(cwd: string): string {
  for (const ref of ["origin/master", "origin/main", "master", "main"]) {
    try {
      const mb = runGit(cwd, ["merge-base", "HEAD", ref], 10_000)
      if (mb) return mb
    } catch {}
  }
  try {
    return runGit(cwd, ["rev-parse", "HEAD~1"], 10_000)
  } catch {
    return "HEAD"
  }
}

export function allocateWorktree(repo: string, runId: string): WorktreeAllocation {
  const abs = resolve(repo)
  const name = `whl-${runId}`
  const parent = dirname(abs)

  if (existsSync(join(parent, ".bear"))) {
    execFileSync(gwtBin(), ["spawn", name], { cwd: parent, encoding: "utf8", timeout: 20_000 })
    return { cwd: join(parent, name), branch: name, kind: "gwt" }
  }

  let top = ""
  try {
    top = runGit(abs, ["rev-parse", "--show-toplevel"], 10_000)
  } catch {
    return { cwd: abs, note: "not-a-git-repo-fallback" }
  }

  const rootDir = process.env.WHL_WORKTREES_DIR
    ? resolve(process.env.WHL_WORKTREES_DIR)
    : join(dirname(top), ".whl-worktrees")
  mkdirSync(rootDir, { recursive: true })
  const wtPath = join(rootDir, name)
  runGit(top, ["worktree", "add", "-b", name, wtPath, "HEAD"])
  return { cwd: wtPath, branch: name, kind: "git" }
}

function resolveRunById(store: Store, id: string): RunRecord | null {
  const msg = store.getMessage(id)
  if (msg?.run_id) return store.getRun(msg.run_id)
  return store.getRun(id)
}

export function diffWorktree(
  store: Store,
  id: string,
  opts: { statOnly?: boolean; base?: string } = {},
): WorktreeDiffResult {
  const run = resolveRunById(store, id)
  if (!run) return { ok: false, reason: `Run or message "${id}" not found` }
  if (!run.worktree) return { ok: false, runId: run.id, reason: `Run "${run.id}" has no worktree` }
  if (!existsSync(run.worktree)) {
    return { ok: false, runId: run.id, worktree: run.worktree, reason: `Worktree does not exist: ${run.worktree}` }
  }

  const wt = run.worktree
  const branch = runGit(wt, ["rev-parse", "--abbrev-ref", "HEAD"], 10_000)
  const base = opts.base ?? detectGitBase(wt)
  const stat = runGit(wt, ["diff", "--stat", base])
  const patch = opts.statOnly ? undefined : runGit(wt, ["diff", base])
  const untrackedRaw = runGit(wt, ["ls-files", "--others", "--exclude-standard"], 10_000)
  const untracked = untrackedRaw ? untrackedRaw.split("\n").filter(Boolean) : []

  return { ok: true, runId: run.id, worktree: wt, branch, base, stat, patch, untracked }
}

function removeWorktreeOnDisk(wtPath: string, force: boolean): { branch?: string } {
  const parent = dirname(wtPath)
  const name = basename(wtPath)

  if (existsSync(join(parent, ".bear"))) {
    const args = ["remove", name, ...(force ? ["--force"] : [])]
    execFileSync(gwtBin(), args, { cwd: parent, encoding: "utf8", timeout: 20_000 })
    return { branch: name }
  }

  const branch = runGit(wtPath, ["rev-parse", "--abbrev-ref", "HEAD"], 10_000)
  const commonDir = resolve(wtPath, runGit(wtPath, ["rev-parse", "--git-common-dir"], 10_000))
  const mainRepo = dirname(commonDir)
  const rmArgs = ["worktree", "remove", ...(force ? ["--force"] : []), wtPath]
  runGit(mainRepo, rmArgs)
  if (branch.startsWith("whl-")) {
    try {
      runGit(mainRepo, ["branch", force ? "-D" : "-d", branch], 10_000)
    } catch {}
  }
  return { branch }
}

export function reapWorktree(
  store: Store,
  id: string,
  opts: { force?: boolean } = {},
): ReapResult {
  const run = resolveRunById(store, id)
  if (!run) return { ok: false, status: "failed", reason: `Run or message "${id}" not found` }
  if (!run.worktree) return { ok: true, runId: run.id, status: "already_gone", reason: "No worktree recorded" }
  if (run.status === "running" && !opts.force) {
    return {
      ok: false,
      runId: run.id,
      worktree: run.worktree,
      status: "skipped",
      reason: `Run "${run.id}" is still running (pass --force to override)`,
    }
  }
  if (!existsSync(run.worktree)) {
    return { ok: true, runId: run.id, worktree: run.worktree, status: "already_gone" }
  }

  try {
    const { branch } = removeWorktreeOnDisk(run.worktree, Boolean(opts.force))
    store.appendEvent(run.id, "worktree_reaped", { worktree: run.worktree, branch, force: Boolean(opts.force) })
    return { ok: true, runId: run.id, worktree: run.worktree, branch, status: "reaped" }
  } catch (err) {
    return {
      ok: false,
      runId: run.id,
      worktree: run.worktree,
      status: "failed",
      reason: (err as Error).message,
    }
  }
}

export function reapAllWorktrees(store: Store, opts: { force?: boolean } = {}): ReapAllResult {
  const reaped: ReapResult[] = []
  const skipped: ReapResult[] = []
  const failed: ReapResult[] = []

  for (const run of store.listRuns(200)) {
    if (!run.worktree || !existsSync(run.worktree)) continue
    const res = reapWorktree(store, run.id, opts)
    if (res.status === "reaped") reaped.push(res)
    else if (res.status === "skipped") skipped.push(res)
    else if (res.status === "failed") failed.push(res)
  }

  return { ok: failed.length === 0, reaped, skipped, failed }
}
