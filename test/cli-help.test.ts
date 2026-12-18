import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { openStore } from "../src/store.ts"

const cli = resolve(dirname(fileURLToPath(import.meta.url)), "..", "bin", "whl.ts")

test("whl <command> --help prints usage and launches nothing (gwt's submit-pr probe runs `whl review --help`)", () => {
  const home = mkdtempSync(join(tmpdir(), "whl-cli-help-"))
  const env = { ...process.env, WHL_DB: join(home, "whl.db"), WHL_TEAMS_DIR: home }
  try {
    for (const args of [["review", "--help"], ["review", "-h"], ["ask", "worker", "ship it", "--help"], ["--help"]]) {
      const r = spawnSync(process.execPath, ["--experimental-strip-types", cli, ...args], { encoding: "utf8", timeout: 20_000, env })
      assert.equal(r.status, 0, `${args.join(" ")} exited ${r.status}: ${r.stderr}`)
      assert.match(r.stdout, /^whl \d/, args.join(" "))
      assert.match(r.stdout, /whl review \[/, args.join(" "))
    }
    const store = openStore(join(home, "whl.db"))
    try {
      assert.equal(store.listRuns(10).length, 0, "a --help call created a run")
    } finally {
      store.close()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
