import assert from "node:assert/strict"
import test from "node:test"
import { openStore } from "../src/store.ts"

test("store round-trips teams, messages, runs, events, and FTS5 knowledge", () => {
  const store = openStore(":memory:")
  try {
    store.upsertTeam({
      name: "emil-ui",
      kind: "static",
      description: "UI polish team",
      agent: "claude",
      level: "thinking",
      skills: ["@emil-design-eng"],
      roots: ["~/.vista"],
      mode: "worktree",
      accepts_followup: false,
      updated_at: 1000,
    })
    store.upsertTeam({
      name: "pro-ch",
      kind: "live",
      description: "ClickHouse OOM expert",
      agent: "opencode",
      skills: [],
      roots: [],
      mode: "readonly",
      repo: "/repo/data",
      session_id: "ses_1",
      accepts_followup: true,
      updated_at: 500,
    })

    assert.equal(store.listTeams().length, 2)
    assert.equal(store.getTeam("emil-ui")?.skills[0], "@emil-design-eng")
    assert.equal(store.getTeam("emil-ui")?.level, "thinking")
    assert.equal(store.getTeam("pro-ch")?.level, undefined)
    assert.equal(store.pruneStaleLiveTeams(100, 1000), 1)
    assert.equal(store.listTeams({ kind: "live" }).length, 0)

    store.enqueueMessage({
      id: "m-1",
      to_team: "emil-ui",
      repo: "/repo/web",
      mode: "worktree",
      goal: "Fix modal jank",
      files: ["src/Modal.tsx"],
      constraints: ["no new deps"],
      hop_count: 1,
      status: "queued",
    })
    store.updateMessage("m-1", { status: "done", result_text: "Fixed", result_branch: "whl-r-1" })
    const msg = store.getMessage("m-1")
    assert.equal(msg?.status, "done")
    assert.equal(msg?.result_branch, "whl-r-1")

    store.createRun({
      id: "r-1",
      kind: "task",
      team: "emil-ui",
      agent: "claude",
      cwd: "/repo/web",
      status: "running",
    })
    store.appendEvent("r-1", "permission", { decision: "allow" })
    store.updateRun("r-1", { status: "done", summary: "ok" })
    assert.equal(store.getRun("r-1")?.status, "done")
    assert.equal(store.listEvents("r-1").length, 1)

    store.publishKnowledge({
      id: "k-1",
      session_id: "ses_1",
      repo: "/repo/data",
      commit_sha: "abc123",
      topic: "clickhouse-oom batch size",
      files: ["src/Modal.tsx"],
      body: "Use max_block_size=8192 to avoid OOM in export-worker.",
    })
    // Punctuation like '-' and '/' must not crash FTS5 MATCH
    const hits = store.searchKnowledge("clickhouse-oom export-worker")
    assert.equal(hits.length, 1)
    assert.equal(hits[0].id, "k-1")
    const pathHits = store.searchKnowledge("src/Modal.tsx")
    assert.equal(pathHits.length, 0)
  } finally {
    store.close()
  }
})
