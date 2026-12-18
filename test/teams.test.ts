import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { openStore } from "../src/store.ts"
import { parseTeamCard, syncStaticTeams } from "../src/teams.ts"

test("teams parser validates fields, refuses unknown keys (INV-2), and syncs to store", () => {
  const dir = mkdtempSync(join(tmpdir(), "whl-teams-"))
  const store = openStore(":memory:")
  try {
    assert.throws(
      () => parseTeamCard(`name = "bad"\ndescription = "x"\nagent = "claude"\nrogue = 1\n`, "bad.toml"),
      /unknown field "rogue"/,
    )
    assert.throws(
      () => parseTeamCard(`name = "bad"\ndescription = "x"\nagent = "opencode"\nmodel = "zhipuai-coding-plan/glm-5.3"\n`, "bad3.toml"),
      /refuses direct model ids/,
    )
    assert.throws(
      () => parseTeamCard(`name = "bad"\ndescription = "x"\nagent = "opencode"\nlevel = "glm-5.3"\n`, "bad4.toml"),
      /"level": whl refuses direct model ids/,
    )
    assert.equal(parseTeamCard(`name = "agy-team"\ndescription = "x"\nagent = "agy"\nlevel = "simple"\n`, "agy.toml").level, "simple")
    assert.throws(
      () => parseTeamCard(`name = "BadName"\ndescription = "x"\nagent = "claude"\n`, "bad2.toml"),
      /"name" must match/,
    )

    writeFileSync(
      join(dir, "emil-ui.toml"),
      [
        `name = "emil-ui"`,
        `description = "UI polish"`,
        `agent = "claude"`,
        `skills = ["@emil-design-eng", "@animate"]`,
        `roots = ["~/.vista"]`,
        `mode = "worktree"`,
      ].join("\n"),
    )
    const synced = syncStaticTeams(store, [dir])
    assert.equal(synced.length, 1)
    assert.deepEqual(store.getTeam("emil-ui")?.skills, ["@emil-design-eng", "@animate"])
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
