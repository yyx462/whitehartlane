import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { consultSession } from "../src/consult.ts"
import { dispatchTask } from "../src/dispatcher.ts"
import { acpRuntime } from "../src/runtime.ts"
import { openStore } from "../src/store.ts"
import { loadTeamCards } from "../src/teams.ts"

const testDir = dirname(fileURLToPath(import.meta.url))
const fakeAgentPath = resolve(testDir, "fake-acp-agent.mjs")
const teamsDir = resolve(testDir, "..", "teams")

test("consultSession forks read-only, denies writes, caches to FTS5, and Decision Gate notifies on hop cap", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-consult-"))
  const store = openStore(":memory:")
  try {
    // 1. Starter Team Cards parse cleanly
    const cards = loadTeamCards([teamsDir])
    assert.deepEqual(cards.map((c) => c.name).sort(), ["emil-ui", "pr-review", "research"])

    // 2. Pro session exposed on Blackboard
    store.upsertTeam({
      name: "pro-ch",
      kind: "live",
      description: "ClickHouse pro",
      agent: "custom",
      command: ["node", fakeAgentPath],
      skills: [],
      roots: [],
      mode: "readonly",
      repo,
      session_id: "ses_pro_1",
      accepts_followup: true,
    })

    // 3. Live consult forks session in strict readonly mode and denies writes
    const live = await consultSession(
      store,
      { team: "pro-ch", question: "[TEST_WRITE_DENY] How should batch size work?" },
      { runtimeFactory: () => acpRuntime },
    )
    assert.equal(live.ok, true)
    assert.equal(live.source, "acp-fork")
    assert.equal(live.session_id, "ses_pro_1-fork")
    assert.match(live.answer ?? "", /write:reject_once/)
    assert.ok(live.knowledge_id)
    // The consult's run row carries a job minted from the question, typed solo — the same contract as every other door.
    assert.match(store.getRun(live.run_id!)?.job_id ?? "", /^\d{8}-\d{6}-test-write-deny/)
    assert.equal(store.getRun(live.run_id!)?.job_type, "solo")

    // 4. Subsequent cache-only consult hits FTS5 with 0 runtime spawns
    let runtimeCalled = false
    const cached = await consultSession(
      store,
      { question: "batch size", repo, cache_only: true },
      {
        runtimeFactory: () => {
          runtimeCalled = true
          return acpRuntime
        },
      },
    )
    assert.equal(runtimeCalled, false)
    assert.equal(cached.ok, true)
    assert.equal(cached.source, "cache")
    assert.equal(cached.cached_hits.length, 1)

    // 5. Decision Gate invokes notify on hop cap
    const notices: Array<{ title: string; body: string; key?: string }> = []
    const capped = await dispatchTask(
      store,
      { to: "pro-ch", goal: "Loop forever", repo, hop_count: 4 },
      {
        notify: (title, body, key) => {
          notices.push({ title, body, key })
          return true
        },
      },
    )
    assert.equal(capped.ok, false)
    assert.equal(capped.status, "needs_human")
    assert.equal(notices.length, 1)
    assert.equal(notices[0].key, "whl:hop:pro-ch")
  } finally {
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})
