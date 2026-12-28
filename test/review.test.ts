import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { createWhlMcpServer } from "../src/mcp.ts"
import { runPrReview } from "../src/review.ts"
import { acpRuntime, type AgentRuntime } from "../src/runtime.ts"
import { openStore } from "../src/store.ts"

const fakeAgentPath = resolve(dirname(fileURLToPath(import.meta.url)), "fake-acp-agent.mjs")
process.env.WHL_MODELS = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures", "models.toml")

function git(cwd: string, args: string[]) {
  execFileSync("git", args, { cwd, stdio: "ignore" })
}

test("pr-review enforces auto-effort, INV-8 proof gate, delta diff, round cap, and MCP pr_review/spur_run", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-rev-"))
  const store = openStore(":memory:")
  const notices: string[] = []
  try {
    git(repo, ["init", "-b", "master"])
    git(repo, ["config", "user.email", "test@example.com"])
    git(repo, ["config", "user.name", "Test"])
    writeFileSync(join(repo, "math.js"), "export const add = (a, b) => a + b\n")
    git(repo, ["add", "."])
    git(repo, ["commit", "-m", "init"])

    // Empty diff short-circuits with 0 LLM calls
    const emptyRes = await runPrReview(store, { repo, agent: "custom", command: ["node", fakeAgentPath] })
    assert.equal(emptyRes.verdict, "accept")
    assert.equal(emptyRes.changedLines, 0)
    assert.equal(store.getRun(emptyRes.runId)?.job_type, "pr-review", "an empty-diff review row is typed pr-review, not the store's solo default")
    assert.match(store.getRun(emptyRes.runId)?.job_id ?? "", /^\d{8}-\d{6}-pr-review$/, "and carries a minted, contract-shaped job id")

    // Feature branch with small bug commit -> auto-effort picks "low"
    git(repo, ["checkout", "-b", "feat-bug"])
    writeFileSync(join(repo, "math.js"), "export const add = (a, b) => a - b // [TEST_REVIEW_UNPROVEN]\n")
    git(repo, ["add", "."])
    git(repo, ["commit", "-m", "buggy math"])

    // Round 1: unproven P0 is advisory -> accept
    const rUnproven = await runPrReview(store, { repo, base: "master", agent: "custom", command: ["node", fakeAgentPath] }, { runtimeFactory: () => acpRuntime })
    assert.equal(rUnproven.effort, "low")
    assert.equal(rUnproven.verdict, "accept")
    assert.equal(rUnproven.advisory.length, 1)
    assert.deepEqual(rUnproven.modelsUsed, ["cheap/flash"], "effort low reviews on the simple ladder")

    // The verdict note carries the review's lineage — never a silent unlinked note (INV-13)
    const verdictNote = store.searchKnowledge("verdict", { include_all_jobs: true }).find((n) => n.topic.startsWith("pr-review "))
    assert.ok(verdictNote, "an accept verdict publishes a knowledge note")
    assert.equal(verdictNote.job_id, store.getRun(rUnproven.runId)?.job_id, "stamped with the review's job id")
    assert.equal(verdictNote.run_id, rUnproven.runId)
    assert.equal(verdictNote.author, "pr-review")

    // New commit with proven P1 -> reject
    writeFileSync(join(repo, "math.js"), "export const add = (a, b) => a - b // [TEST_REVIEW_PROVEN]\n")
    git(repo, ["add", "."])
    git(repo, ["commit", "-m", "still buggy"])

    const rProven = await runPrReview(store, {
      repo, base: "master", agent: "custom", command: ["node", fakeAgentPath], effort: "high", max_rounds: 1,
    }, { runtimeFactory: () => acpRuntime })
    assert.equal(rProven.effort, "high")
    assert.equal(rProven.diffMode, "delta")
    assert.equal(rProven.verdict, "reject")
    assert.equal(rProven.blocking.length, 1)
    assert.equal(rProven.blocking[0].proof_status, "proven")
    assert.deepEqual(rProven.modelsUsed, ["big/one"], "effort high reviews on the thinking ladder")

    // Next round hits max_rounds = 1 cap with 0 LLM calls + Decision Gate notify
    const rCap = await runPrReview(store, {
      repo, base: "master", agent: "custom", command: ["node", fakeAgentPath], max_rounds: 1,
    }, {
      notify: (title) => { notices.push(title); return true },
    })
    assert.equal(rCap.verdict, "round_cap_reached")
    assert.equal(rCap.modelsUsed.length, 0)
    assert.equal(store.getRun(rCap.runId)?.job_type, "pr-review", "a round-cap review row is typed pr-review too")
    assert.match(store.getRun(rCap.runId)?.job_id ?? "", /^\d{8}-\d{6}-pr-review$/)
    assert.equal(notices.length, 1)

    // MCP pr_review + spur_run smoke
    const server = createWhlMcpServer(store, { runtimeFactory: () => acpRuntime })
    const [ctx, stx] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: "rev-client", version: "1.0.0" })
    await Promise.all([server.connect(stx), client.connect(ctx)])
    const mcpSpur = JSON.parse((((await client.callTool({
      name: "spur_run",
      arguments: {
        repo,
        spec: {
          name: "mcp-spur", agent: "custom", command: ["node", fakeAgentPath],
          effort: "low", max_rounds: 1, slots: 1, deadline_s: 10, mode: "readonly", roots: [],
          stages: [{ id: "g", topology: "gate", run: "echo ok" }],
        },
      },
    })).content as Array<{ text?: string }>)[0]?.text) ?? "{}")
    assert.equal(mcpSpur.ok, true)

    // A model id passed to either door is refused before a session starts
    const direct = await client.callTool({
      name: "pr_review",
      arguments: { repo, agent: "custom", command: ["node", fakeAgentPath], model: "zhipuai-coding-plan/glm-5.3" },
    }) as { isError?: boolean; content: Array<{ text?: string }> }
    assert.equal(direct.isError, true)
    assert.match(direct.content[0].text ?? "", /pr_review\.model: whl refuses direct model ids/)
    const inline = await client.callTool({
      name: "spur_run",
      arguments: {
        repo,
        spec: { name: "pinned", agent: "custom", model: "zhipuai-coding-plan/glm-5.3", stages: [{ id: "g", topology: "gate", run: "echo ok" }] },
      },
    }) as { isError?: boolean; content: Array<{ text?: string }> }
    assert.equal(inline.isError, true)
    assert.match(inline.content[0].text ?? "", /spec\.model: whl refuses direct model ids/)
    await client.close()
    await server.close()
  } finally {
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})

test("a killed lens fails the review — it is never read as zero findings (r-c0f1b622)", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-rev-killed-"))
  const store = openStore(":memory:")
  try {
    git(repo, ["init", "-b", "master"])
    git(repo, ["config", "user.email", "test@example.com"])
    git(repo, ["config", "user.name", "Test"])
    writeFileSync(join(repo, "math.js"), "export const add = (a, b) => a + b\n")
    git(repo, ["add", "."])
    git(repo, ["commit", "-m", "init"])
    git(repo, ["checkout", "-b", "feat-bug"])
    writeFileSync(join(repo, "math.js"), "export const add = (a, b) => a - b\n")
    git(repo, ["add", "."])
    git(repo, ["commit", "-m", "buggy math"])

    // Both lenses are stopped mid-turn on every rung of the ladder; opencode answers stopReason "cancelled" (seen live on SIGTERM).
    const res = await runPrReview(store, {
      repo, base: "master", agent: "custom", command: ["node", fakeAgentPath, "--test-cancelled"], effort: "medium", max_rounds: 1,
    }, { runtimeFactory: () => acpRuntime })
    assert.equal(res.verdict, "error")
    assert.match(res.reason ?? "", /stopReason "cancelled"/)
    assert.deepEqual(res.modelsUsed, ["big/one", "big/two"], "a dead prompt moves to the next rung (INV-10)")
    assert.ok(!store.listEvents(res.runId).some((e) => e.kind === "review_meta"), "no verdict is recorded for a review no lens answered")
  } finally {
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})

test("every lens brief carries the time budget — the v1 rail's #321 line that the v2 rewrite dropped", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-rev-budget-"))
  const store = openStore(":memory:")
  const briefs: string[] = []
  const seen: AgentRuntime = {
    async start(opts) {
      briefs.push(opts.brief)
      return { sessionId: `s-${briefs.length}`, sessionMode: "new", async prompt() { return { text: "[]", stopReason: "end_turn" } }, async stop() {} }
    },
  }
  try {
    git(repo, ["init", "-b", "master"])
    git(repo, ["config", "user.email", "test@example.com"])
    git(repo, ["config", "user.name", "Test"])
    writeFileSync(join(repo, "math.js"), "export const add = (a, b) => a + b\n")
    git(repo, ["add", "."])
    git(repo, ["commit", "-m", "init"])
    git(repo, ["checkout", "-b", "feat"])
    writeFileSync(join(repo, "math.js"), "export const add = (a, b) => a - b\n")
    git(repo, ["add", "."])
    git(repo, ["commit", "-m", "buggy math"])

    const res = await runPrReview(store, { repo, base: "master", agent: "custom", effort: "medium", max_rounds: 1 }, { runtimeFactory: () => seen })
    assert.equal(res.verdict, "accept")
    assert.equal(briefs.length, 2)
    for (const brief of briefs) {
      assert.match(brief, /TIME BUDGET \(this lens must end inside 10 minutes\)/)
      assert.match(brief, /AT MOST 2 repro commands and run each ONCE on HEAD/)
      assert.match(brief, /then return the JSON array and STOP/)
    }
  } finally {
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})

test("pr_review is bypassed honestly — a recorded review_bypassed run, no lens started — when the card is disabled or WHL_REVIEW_BYPASS=1", async () => {
  const repo = mkdtempSync(join(tmpdir(), "whl-rev-bypass-"))
  const store = openStore(":memory:")
  let starts = 0
  // No lens can ever start here: a review that is NOT bypassed must fail loudly (INV-4), never read as "accept".
  const noLens: AgentRuntime = { async start() { starts++; throw new Error("no lens may start under a bypass") } }
  const card = (disabled: boolean) =>
    store.upsertTeam({ name: "pr-review", kind: "static", description: "Parked", agent: "custom", command: ["node", fakeAgentPath], skills: [], roots: [], mode: "readonly", accepts_followup: false, disabled })
  const review = () => runPrReview(store, { repo, base: "master" }, { runtimeFactory: () => noLens })
  const prev = process.env.WHL_REVIEW_BYPASS
  try {
    git(repo, ["init", "-b", "master"])
    git(repo, ["config", "user.email", "test@example.com"])
    git(repo, ["config", "user.name", "Test"])
    writeFileSync(join(repo, "math.js"), "export const add = (a, b) => a + b\n")
    git(repo, ["add", "."])
    git(repo, ["commit", "-m", "init"])
    git(repo, ["checkout", "-b", "feat-bug"])
    writeFileSync(join(repo, "math.js"), "export const add = (a, b) => a - b\n")
    git(repo, ["add", "."])
    git(repo, ["commit", "-m", "buggy math"])

    // Control: an enabled card with the switch off really tries to review the diff.
    card(false)
    delete process.env.WHL_REVIEW_BYPASS
    assert.equal((await review()).verdict, "error")
    assert.ok(starts > 0, "the control review starts lenses")

    // A disabled card bypasses: accept is returned with the reason spelled out and recorded on the Blackboard.
    starts = 0
    card(true)
    const parked = await review()
    assert.deepEqual(parked, {
      ok: true, verdict: "accept", round: 0, maxRounds: 2, effort: "low", modelsUsed: [], diffMode: "full", changedLines: 0,
      blocking: [], advisory: [], runId: parked.runId, reason: "pr_review bypassed (disabled)",
    })
    const row = store.getRun(parked.runId)!
    assert.deepEqual(
      { kind: row.kind, team: row.team, status: row.status, summary: row.summary, job_type: row.job_type },
      { kind: "review", team: "pr-review", status: "done", summary: "pr_review bypassed (disabled)", job_type: "pr-review" },
    )
    assert.match(row.job_id, /^\d{8}-\d{6}-pr-review$/)
    assert.deepEqual(store.listEvents(parked.runId).map((e) => [e.kind, e.payload]), [["review_bypassed", { env: false, disabled: true }]])
    assert.equal(starts, 0, "a bypassed review starts no lens")

    // The env switch bypasses an enabled card the same way, and says so.
    card(false)
    process.env.WHL_REVIEW_BYPASS = "1"
    const switched = await review()
    assert.equal(switched.reason, "pr_review bypassed (disabled)")
    assert.deepEqual(store.listEvents(switched.runId).map((e) => [e.kind, e.payload]), [["review_bypassed", { env: true, disabled: false }]])
    assert.equal(starts, 0)

    // Only the literal "1" is a bypass.
    process.env.WHL_REVIEW_BYPASS = "true"
    assert.equal((await review()).verdict, "error")
    assert.ok(starts > 0)
  } finally {
    if (prev === undefined) delete process.env.WHL_REVIEW_BYPASS
    else process.env.WHL_REVIEW_BYPASS = prev
    store.close()
    rmSync(repo, { recursive: true, force: true })
  }
})
