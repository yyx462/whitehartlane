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
    assert.equal(parseTeamCard(`name = "mm-team"\ndescription = "x"\nagent = "opencode:minimax"\n`, "mm.toml").agent, "opencode:minimax")
    assert.equal(parseTeamCard(`name = "grok-team"\ndescription = "x"\nagent = "grok"\n`, "grok.toml").agent, "grok")
    assert.throws(
      () => parseTeamCard(`name = "bad-prof"\ndescription = "x"\nagent = "opencode:BadProfile"\n`, "badp.toml"),
      /"agent" must be one of/,
    )
    assert.throws(
      () => parseTeamCard(`name = "BadName"\ndescription = "x"\nagent = "claude"\n`, "bad2.toml"),
      /"name" must match/,
    )
    assert.throws(
      () => parseTeamCard(`name = "bad5"\ndescription = "x"\nagent = "claude"\ndisabled = "yes"\n`, "bad5.toml"),
      /"disabled" must be a boolean/,
    )
    assert.equal(parseTeamCard(`name = "on"\ndescription = "x"\nagent = "claude"\n`, "on.toml").disabled, undefined)
    assert.equal(parseTeamCard(`name = "off"\ndescription = "x"\nagent = "claude"\ndisabled = true\n`, "off.toml").disabled, true)

    writeFileSync(
      join(dir, "emil-ui.toml"),
      [
        `name = "emil-ui"`,
        `description = "UI polish"`,
        `agent = "claude"`,
        `skills = ["@emil-design-eng", "@animate"]`,
        `roots = ["~/.vista"]`,
        `mode = "worktree"`,
        `disabled = true`,
      ].join("\n"),
    )
    const synced = syncStaticTeams(store, [dir])
    assert.equal(synced.length, 1)
    assert.deepEqual(store.getTeam("emil-ui")?.skills, ["@emil-design-eng", "@animate"])
    assert.equal(store.getTeam("emil-ui")?.disabled, true, "a card's disabled reaches the Blackboard (INV-2)")
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
