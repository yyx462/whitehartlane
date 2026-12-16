#!/usr/bin/env node
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runPrReview } from "../src/review.ts"
import { openStore } from "../src/store.ts"

const tmp = mkdtempSync(join(tmpdir(), "whl-live-rev-"))
const repo = join(tmp, "repo")
const store = openStore(join(tmp, "whl.db"))

const timer = setTimeout(() => {
  console.error("LIVE REVIEW TIMEOUT after 90s")
  process.exit(1)
}, 90_000)

try {
  execFileSync("mkdir", ["-p", repo])
  execFileSync("git", ["init", "-b", "master"], { cwd: repo, stdio: "ignore" })
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "ignore" })
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "ignore" })
  writeFileSync(join(repo, "math.mjs"), "export const add = (a, b) => a + b\n")
  execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" })
  execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" })

  execFileSync("git", ["checkout", "-b", "feat-bug"], { cwd: repo, stdio: "ignore" })
  writeFileSync(join(repo, "math.mjs"), "export const add = (a, b) => a - b\n")
  execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" })
  execFileSync("git", ["commit", "-m", "bug: add subtracts"], { cwd: repo, stdio: "ignore" })

  const t0 = Date.now()
  const res = await runPrReview(store, {
    repo,
    base: "master",
    agent: "opencode",
    effort: "auto",
    max_rounds: 1,
    deadline_s: 60,
  })
  const ms = Date.now() - t0
  console.log("LIVE_REVIEW:", JSON.stringify({ ...res, ms }))
  assert.equal(res.ok, true, `live review failed: ${res.reason}`)
  assert.equal(res.effort, "low")
} finally {
  clearTimeout(timer)
  store.close()
  rmSync(tmp, { recursive: true, force: true })
}
