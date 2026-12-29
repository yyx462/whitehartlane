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

    const valued = run(["ask", "worker", "ship it", "--agent", "agy", "--file", "a.ts", "--file", "b.ts", "--repo", repo], env, repo)
    assert.notEqual(valued.status, 2, `known valued/repeated flags were refused: ${valued.stderr}`)
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(repo, { recursive: true, force: true })
  }
})

test("whl ask --job <id> --type <t> are known valued flags; the job lands linted and typed, or minted from the goal when omitted", () => {
  const home = mkdtempSync(join(tmpdir(), "whl-cli-job-"))
  const repo = mkdtempSync(join(tmpdir(), "whl-cli-job-repo-"))
  const env = { ...process.env, WHL_DB: join(home, "whl.db"), WHL_TEAMS_DIR: home, WHL_HOME: home, WHL_MODELS: models }
  try {
    const fakeAgent = join(root, "test", "fake-acp-agent.mjs")
    writeFileSync(join(home, "worker.toml"), `name = "worker"\ndescription = "CLI flag probe"\nagent = "custom"\ncommand = ["node", ${JSON.stringify(fakeAgent)}]\n`)
    const job = "20261224-120000-ship-it"
    const runIdOf = (r: { status: number | null; stdout: string; stderr: string }) => {
      assert.equal(r.status, 0, `whl ask exited ${r.status}: ${r.stderr || r.stdout}`)
      return (JSON.parse(r.stdout) as { runId: string }).runId
    }
    const explicit = runIdOf(run(["ask", "worker", "ship it", "--repo", repo, "--job", job, "--type", "gantt"], env, repo))
    const minted = runIdOf(run(["ask", "worker", "@tdd fix the modal", "--repo", repo], env, repo))
    const store = openStore(join(home, "whl.db"))
    try {
      assert.notEqual(explicit, job)
      assert.equal(store.getRun(explicit)?.job_id, job)
      assert.equal(store.getRun(explicit)?.job_type, "gantt")
      assert.match(store.getRun(minted)?.job_id ?? "", /^\d{8}-\d{6}-fix-the-modal$/, "no --job: one is minted from the goal, never a bare r-id")
      assert.equal(store.getRun(minted)?.job_type, "solo")
    } finally {
      store.close()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(repo, { recursive: true, force: true })
  }
})

test("whl ask refuses a job_id that is not YYYYMMDD-HHMMSS-<slug> or wears a generic/Team Card slug, and an unknown --type — recording nothing", () => {
  const home = mkdtempSync(join(tmpdir(), "whl-cli-joblint-"))
  const repo = mkdtempSync(join(tmpdir(), "whl-cli-joblint-repo-"))
  const env = { ...process.env, WHL_DB: join(home, "whl.db"), WHL_TEAMS_DIR: home, WHL_HOME: home, WHL_MODELS: models }
  try {
    const fakeAgent = join(root, "test", "fake-acp-agent.mjs")
    writeFileSync(join(home, "worker.toml"), `name = "worker"\ndescription = "CLI flag probe"\nagent = "custom"\ncommand = ["node", ${JSON.stringify(fakeAgent)}]\n`)
    const refused: Array<[string[], RegExp]> = [
      [["--job", "job-cli-1"], /YYYYMMDD-HHMMSS-<slug>/],
      [["--job", "worker"], /YYYYMMDD-HHMMSS-<slug>/],
      [["--job", "20261224-120000-test"], /slug "test" is reserved/],
      [["--job", "20261224-120000-worker"], /slug "worker" is reserved/],
      [["--job", "20261224-120000-research"], /slug "research" is reserved/],
      [["--type", "history"], /--type: unknown job_type "history"/],
      [["--type", "swarm"], /--type: unknown job_type "swarm"/],
    ]
    for (const [flags, expected] of refused) {
      const r = run(["ask", "worker", "ship it", "--repo", repo, ...flags], env, repo)
      assert.equal(r.status, 1, `${flags.join(" ")} exited ${r.status}: ${r.stderr || r.stdout}`)
      assert.match(r.stderr, expected, flags.join(" "))
      assert.equal(r.stdout, "", `${flags.join(" ")} wrote stdout`)
    }
    const store = openStore(join(home, "whl.db"))
    try {
      assert.equal(store.listRuns(10).length, 0, "a refused job_id/--type created a run")
      assert.equal(store.listMessages(10).length, 0, "or a message")
    } finally {
      store.close()
    }
    const help = run(["ask", "worker", "ship it", "--help"], env, repo)
    assert.match(help.stdout, /\[--job <id>\] \[--type solo\|partners\|seminar\|council\|gantt\|pr-review\|custom\]/, "usage names both flags")
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(repo, { recursive: true, force: true })
  }
})
