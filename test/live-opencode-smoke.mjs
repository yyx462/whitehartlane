#!/usr/bin/env node
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { consultSession } from "../src/consult.ts"
import { dispatchTask } from "../src/dispatcher.ts"
import { openStore } from "../src/store.ts"

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const tmp = mkdtempSync(join(tmpdir(), "whl-live-opencode-"))
const store = openStore(join(tmp, "whl.db"))

const hardTimer = setTimeout(() => {
  console.error("LIVE SMOKE TIMEOUT after 90s")
  process.exit(1)
}, 90_000)

try {
  store.upsertTeam({
    name: "live-opencode",
    kind: "static",
    description: "Live OpenCode ACP smoke team",
    agent: "opencode",
    skills: [],
    roots: [],
    mode: "readonly",
    accepts_followup: false,
  })

  const t0 = Date.now()
  const askRes = await dispatchTask(store, {
    to: "live-opencode",
    goal: "Read package.json in the current directory and reply in ONE short line with only the package name and version.",
    repo,
    mode: "readonly",
    wait: true,
  })
  const askMs = Date.now() - t0
  const events = askRes.runId ? store.listEvents(askRes.runId) : []
  const initEvt = events.find((e) => e.kind === "init")
  console.log("LIVE_ASK:", JSON.stringify({
    ok: askRes.ok,
    status: askRes.status,
    ms: askMs,
    sessionId: askRes.sessionId,
    answer: askRes.resultText?.trim(),
    capabilities: initEvt?.payload ?? null,
  }))
  assert.equal(askRes.ok, true, `team_ask failed: ${askRes.reason}`)
  assert.ok(askRes.sessionId, "missing opencode sessionId")
  assert.match(askRes.resultText ?? "", /2\.0\.0-alpha\.1/)

  const t1 = Date.now()
  const consultRes = await consultSession(store, {
    agent: "opencode",
    repo,
    session_id: askRes.sessionId,
    question: "In one short sentence, what package version did you just read?",
    skip_cache: true,
    deadline_ms: 45_000,
  })
  const consultMs = Date.now() - t1
  const cached = store.searchKnowledge("package version", { repo })
  console.log("LIVE_CONSULT:", JSON.stringify({
    ok: consultRes.ok,
    source: consultRes.source,
    ms: consultMs,
    sessionId: consultRes.session_id,
    answer: consultRes.answer?.trim(),
    cachedCount: cached.length,
  }))
  assert.equal(consultRes.ok, true, `consult failed: ${consultRes.reason}`)
  assert.equal(consultRes.source, "acp-fork")
  assert.ok(cached.length >= 1, "expected cached FTS5 row")
} finally {
  clearTimeout(hardTimer)
  store.close()
  rmSync(tmp, { recursive: true, force: true })
}
