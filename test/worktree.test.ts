import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { openStore } from "../src/store.ts"
import { allocateWorktree, diffWorktree, reapAllWorktrees, reapWorktree } from "../src/worktree.ts"

function initGitRepo(dir: string) {
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" })
  execFileSync("git", ["config", "user.email", "test@whl.local"], { cwd: dir, stdio: "ignore" })
  execFileSync("git", ["config", "user.name", "WHL Test"], { cwd: dir, stdio: "ignore" })
  writeFileSync(join(dir, "app.ts"), "export const x = 1\n", "utf8")
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" })
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" })
}

test("allocateWorktree, diffWorktree, and reapWorktree handle generic git repos cleanly", () => {
  const root = mkdtempSync(join(tmpdir(), "whl-wt-test-"))
  const repo = join(root, "repo")
  const wtRoot = join(root, "wts")
  const plainDir = join(root, "plain")
  execFileSync("mkdir", ["-p", repo, plainDir])
  initGitRepo(repo)

  const prevDir = process.env.WHL_WORKTREES_DIR
  process.env.WHL_WORKTREES_DIR = wtRoot
  const store = openStore(":memory:")

  try {
    // Non-git fallback
    const nonGit = allocateWorktree(plainDir, "r-nogit")
    assert.equal(nonGit.cwd, plainDir)
    assert.equal(nonGit.branch, undefined)
    assert.equal(nonGit.note, "not-a-git-repo-fallback")

    // Generic git worktree allocation
    const alloc = allocateWorktree(repo, "r-1111")
    assert.equal(alloc.kind, "git")
    assert.equal(alloc.branch, "whl-r-1111")
    assert.ok(existsSync(alloc.cwd))
    assert.notEqual(alloc.cwd, repo)

    store.createRun({
      id: "r-1111",
      kind: "task",
      team: "dev",
      agent: "opencode",
      cwd: alloc.cwd,
      worktree: alloc.cwd,
      status: "running",
    })
    store.enqueueMessage({
      id: "m-1111",
      to_team: "dev",
      repo,
      mode: "worktree",
      goal: "edit app",
      files: [],
      constraints: [],
      hop_count: 1,
      status: "running",
      run_id: "r-1111",
    })

    // Modify tracked file + add untracked file inside isolated worktree
    writeFileSync(join(alloc.cwd, "app.ts"), "export const x = 42\n", "utf8")
    writeFileSync(join(alloc.cwd, "new.txt"), "hello\n", "utf8")

    // Diff by msgId (full) and by runId (statOnly)
    const fullDiff = diffWorktree(store, "m-1111")
    assert.equal(fullDiff.ok, true)
    assert.equal(fullDiff.branch, "whl-r-1111")
    assert.match(fullDiff.stat ?? "", /app\.ts/)
    assert.match(fullDiff.patch ?? "", /\+export const x = 42/)
    assert.deepEqual(fullDiff.untracked, ["new.txt"])

    const statDiff = diffWorktree(store, "r-1111", { statOnly: true })
    assert.equal(statDiff.ok, true)
    assert.equal(statDiff.patch, undefined)
    assert.match(statDiff.stat ?? "", /app\.ts/)

    // INV-1: refuse to reap while running without --force
    const blocked = reapWorktree(store, "r-1111")
    assert.equal(blocked.ok, false)
    assert.equal(blocked.status, "skipped")
    assert.ok(existsSync(alloc.cwd))

    // Mark done and reap (dirty worktree needs force=true)
    store.updateRun("r-1111", { status: "done" })
    const reaped = reapWorktree(store, "m-1111", { force: true })
    assert.equal(reaped.ok, true)
    assert.equal(reaped.status, "reaped")
    assert.equal(existsSync(alloc.cwd), false)
    assert.ok(store.listEvents("r-1111").some((e) => e.kind === "worktree_reaped"))

    // Idempotent second reap
    const again = reapWorktree(store, "r-1111")
    assert.equal(again.ok, true)
    assert.equal(again.status, "already_gone")

    // reapAllWorktrees skips running and reaps done
    const a2 = allocateWorktree(repo, "r-2222")
    const a3 = allocateWorktree(repo, "r-3333")
    store.createRun({ id: "r-2222", kind: "task", team: "dev", agent: "opencode", cwd: a2.cwd, worktree: a2.cwd, status: "done" })
    store.createRun({ id: "r-3333", kind: "task", team: "dev", agent: "opencode", cwd: a3.cwd, worktree: a3.cwd, status: "running" })

    const allRes = reapAllWorktrees(store)
    assert.equal(allRes.ok, true)
    assert.equal(allRes.reaped.length, 1)
    assert.equal(allRes.reaped[0].runId, "r-2222")
    assert.equal(allRes.skipped.length, 1)
    assert.equal(allRes.skipped[0].runId, "r-3333")
    assert.equal(existsSync(a2.cwd), false)
    assert.equal(existsSync(a3.cwd), true)

    // Clean up r-3333
    reapWorktree(store, "r-3333", { force: true })
  } finally {
    store.close()
    if (prevDir === undefined) delete process.env.WHL_WORKTREES_DIR
    else process.env.WHL_WORKTREES_DIR = prevDir
    rmSync(root, { recursive: true, force: true })
  }
})
