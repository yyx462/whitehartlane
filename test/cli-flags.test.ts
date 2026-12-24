import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { openStore } from "../src/store.ts"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const cli = join(root, "bin", "whl.ts")
const models = join(root, "test", "fixtures", "models.toml")

function run(args: string[], env: NodeJS.ProcessEnv, cwd?: string) {
  return spawnSync(process.execPath, ["--experimental-strip-types", cli, ...args], {
    encoding: "utf8", timeout: 8_000, env, cwd,
  })
}

test("whl commands refuse unknown flags with a usage error and record no run", () => {
  const home = mkdtempSync(join(tmpdir(), "whl-cli-flags-"))
  const repo = mkdtempSync(join(tmpdir(), "whl-cli-flags-repo-"))
  const env = { ...process.env, WHL_DB: join(home, "whl.db"), WHL_TEAMS_DIR: home, WHL_HOME: home, WHL_MODELS: models }
  try {
    spawnSync("git", ["init", "-b", "master"], { cwd: repo, stdio: "ignore" })
    spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "ignore" })
    spawnSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "ignore" })
    writeFileSync(join(repo, "README.md"), "ok\n")
    spawnSync("git", ["add", "."], { cwd: repo, stdio: "ignore" })
    spawnSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" })

    const unknown = [
      ["status", "--bogus-flag"],
      ["review", "--repo", repo, "--bogus-flag"],
      ["review", "--repo", repo, "--base", "master", "-x"],
      ["teams", "--bogus-flag"],
      ["models", "--bogus-flag"],
      ["ask", "worker", "ship it", "--file", "a.ts", "--file", "b.ts", "--bogus-flag"],
      ["consult", "worker", "why?", "--bogus-flag"],
      ["spur", "missing.toml", "--repo", repo, "--bogus-flag"],
      ["diff", "r-none", "--stat", "--bogus-flag"],
      ["reap", "--all", "--bogus-flag"],
      ["knowledge", "search", "query", "--repo", repo, "--bogus-flag"],
      ["knowledge", "add", "--topic", "t", "--repo", repo, "--body", "b", "--bogus-flag"],
      ["mcp", "--bogus-flag"],
      ["review", "--repo", "--bogus-flag"],
    ]
    for (const args of unknown) {
      const r = run(args, env, repo)
      assert.equal(r.status, 2, `${args.join(" ")} exited ${r.status}: ${r.stderr || r.stdout}`)
      assert.match(r.stderr, /Unknown flag: /, args.join(" "))
      assert.match(r.stderr, /Usage:/, args.join(" "))
      assert.match(r.stderr, /whl review \[/, args.join(" "))
      assert.equal(r.stdout, "", `${args.join(" ")} wrote stdout`)
    }

    const store = openStore(join(home, "whl.db"))
    try {
      assert.equal(store.listRuns(10).length, 0, "an unknown flag created a run")
    } finally {
      store.close()
    }

    for (const args of [
      ["status"],
      ["status", "missing-id"],
      ["teams"],
      ["models"],
      ["knowledge", "search", "query", "--repo", repo],
      ["knowledge", "search", "query", "--repo", repo, "--repo", home],
      ["review", "--help"],
    ]) {
      const r = run(args, env, repo)
      assert.equal(r.status, 0, `${args.join(" ")} exited ${r.status}: ${r.stderr}`)
    }

    const valued = run(["ask", "worker", "ship it", "--file", "a.ts", "--file", "b.ts", "--repo", repo], env, repo)
    assert.notEqual(valued.status, 2, `known valued/repeated flags were refused: ${valued.stderr}`)
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(repo, { recursive: true, force: true })
  }
})

test("whl ask --job <id> is a known valued flag and lands as the run's job_id on the Blackboard", () => {
  const home = mkdtempSync(join(tmpdir(), "whl-cli-job-"))
  const repo = mkdtempSync(join(tmpdir(), "whl-cli-job-repo-"))
  const env = { ...process.env, WHL_DB: join(home, "whl.db"), WHL_TEAMS_DIR: home, WHL_HOME: home, WHL_MODELS: models }
  try {
    const fakeAgent = join(root, "test", "fake-acp-agent.mjs")
    writeFileSync(join(home, "worker.toml"), `name = "worker"\ndescription = "CLI flag probe"\nagent = "custom"\ncommand = ["node", ${JSON.stringify(fakeAgent)}]\n`)
    const r = run(["ask", "worker", "ship it", "--repo", repo, "--job", "job-cli-1"], env, repo)
    assert.equal(r.status, 0, `whl ask --job exited ${r.status}: ${r.stderr || r.stdout}`)
    const runId = (JSON.parse(r.stdout) as { runId: string }).runId
    assert.notEqual(runId, "job-cli-1")
    const store = openStore(join(home, "whl.db"))
    try {
      assert.equal(store.getRun(runId)?.job_id, "job-cli-1")
    } finally {
      store.close()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(repo, { recursive: true, force: true })
  }
})
