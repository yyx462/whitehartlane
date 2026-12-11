// abort-census-close — keeper-0001's law, pinned: an abort never leaves a
// live pane or agent of its Job, whatever any ledger says.
//
// THE RECEIPT (2026-12-10): `whl abort` printed "retire REFUSED (not in
// ledger) — it survives as a zombie" for every pane of j-fba838,
// j-308d53 and j-bb6f36 — nine lens panes — and booked all nine dead
// anyway. The rows existed: in shep's ledger for scope wJ-p3J, the pane
// the orchestrator was born from (read on 2026-12-11: nine rows, `since`
// 16:20–16:23, every pane booked `died` at the aborts of 16:22–16:27).
// shep's ledgers are PER SCOPE (SHEP_SCOPE, else HERDR_PANE_ID), so
// `shep retire` run from the aborting pane read a ledger that never
// owned the rows. #119 made that refusal LOUD; it still booked the
// death, and it still asked one ledger what is alive.
//
// THE LAW: "alive" is herdr's census (`herdr pane list`), never a
// ledger. The close pass walks every door that can reach a pane — shep
// in the caller's scope, shep in the scope whose ledger holds the row,
// herdr itself by pane id — then re-reads the census. A pane herdr
// still lists is NOT booked dead: it is named, with the command that
// still can, and abort exits non-zero. BOTH abort arms run it (the kill
// arm and the parked decline arm — every door), and a pane standing in
// the Job's run dir that the Job never booked dies with the Job too.
//
// The lane is the delivery, not the call: shep and herdr are PATH
// stubs over ONE world file (the repo's stub-bin convention), so the
// assertions read what the receiver actually got.
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { retirePanesVerified, type PaneRunner } from "../../src/adapters/teardown.ts"

// the OS disk is a private home before the store loads (the repo's repro
// convention)
const HOME = mkdtempSync(join(tmpdir(), "whl-k0001-home-"))
process.env.AGENTIC_OS_HOME = HOME
process.env.AGENTIC_OS_NOTIFY = "0"

import test from "node:test"

const { attachPane, createJob, loadJob, openSession, ownsRunDir, saveJob } = await import("../../src/adapters/store.ts")

const ROOT = fileURLToPath(new URL("../..", import.meta.url))
const BIN = join(ROOT, "bin", "whitehartlane")
const NODE_DIR = dirname(process.execPath)

// the abort always runs from ANOTHER scope than the fleet's — the shape
// of the receipt (the person aborts from their own pane, the orchestrator
// recorded from the levy pane's)
const CALLER_SCOPE = "whl-test"
const FLEET_SCOPE = "wJ-p3J"

type WorldPane = { pane_id: string; cwd: string }
type Ledger = Record<string, [string, string, string][]>

// --- the receiver: one world file behind two PATH stubs ----------------------

const FAKE_WORLD = `
const fs = require("node:fs")
const path = require("node:path")
const state = () => process.env.STUB_STATE
const read = (name) => JSON.parse(fs.readFileSync(path.join(state(), name), "utf8"))
const write = (name, value) => fs.writeFileSync(path.join(state(), name), JSON.stringify(value))
const log = (line) => fs.appendFileSync(path.join(state(), "calls.log"), line + "\\n")
// herdr's own close: a listed pane dies with the agent it hosts. A pane
// named in world.uncloseable refuses — the close that does not land.
function close(pane) {
  const world = read("world.json")
  const at = world.panes.findIndex((p) => p.pane_id === pane)
  if (at === -1) return { gone: true }
  if (world.uncloseable.includes(pane)) return { refused: true }
  world.panes.splice(at, 1)
  world.agents = world.agents.filter((a) => a.pane_id !== pane)
  write("world.json", world)
  return { closed: true }
}
module.exports = { read, write, log, close }
`

// herdr's parse contract (result.panes[].pane_id — the same line the rail
// reads) and its errors: JSON on stderr, exit 1
const HERDR = `
const w = require("./fake-world.cjs")
const args = process.argv.slice(2)
w.log("herdr " + args.join(" "))
const emit = (o) => console.log(JSON.stringify(o))
const fail = (code, message) => { console.error(JSON.stringify({ error: { code, message } })); process.exit(1) }
if (args[0] === "pane" && args[1] === "list") { emit({ id: "cli:pane:list", result: { panes: w.read("world.json").panes, type: "pane_list" } }); process.exit(0) }
if (args[0] === "pane" && args[1] === "send-keys") { emit({ id: "cli:pane:send-keys", result: { ok: true } }); process.exit(0) }
if (args[0] === "pane" && args[1] === "close") {
  const r = w.close(args[2])
  if (r.refused) fail("close_refused", "pane " + args[2] + " refused the close")
  if (r.gone) fail("pane_not_found", "pane " + args[2] + " not found")
  emit({ id: "cli:pane:close", result: { pane_id: args[2] }, type: "pane_close" }); process.exit(0)
}
if (args[0] === "agent" && args[1] === "list") { emit({ id: "cli:agent:list", result: { agents: w.read("world.json").agents, type: "agent_list" } }); process.exit(0) }
w.log("herdr stub: unsupported " + args.join(" "))
process.exit(2)
`

// shep's scope law (shep.sh shep_scope_id): SHEP_SCOPE wins, else the
// pane — and `retire` reads ONE ledger, the caller's
const SHEP = `
const w = require("./fake-world.cjs")
const args = process.argv.slice(2)
const scope = (process.env.SHEP_SCOPE || process.env.HERDR_PANE_ID || "").replace(":", "-") || "legacy"
w.log("shep " + args.join(" ") + " @" + scope)
const load = () => w.read("ledgers.json")
if (args[0] === "status") {
  const ledgers = load()
  const all = args[1] === "--all"
  const scopes = all ? Object.keys(ledgers) : [scope]
  let total = 0
  for (const s of scopes) {
    const rows = ledgers[s] || []
    if (all && rows.length === 0) continue
    total += rows.length
    if (all) console.log("scope: " + s + " (stub) — " + rows.length + " tracked")
    console.log("name  pane  state  since")
    for (const [pane, label, ts] of rows) console.log(label + "  " + pane + "  -  " + ts)
  }
  console.log("status: " + total + " tracked")
  process.exit(0)
}
if (args[0] === "prune") process.exit(0)
if (args[0] === "retire") {
  const ledgers = load()
  const row = (ledgers[scope] || []).find((r) => r[1] === args[1] || r[0] === args[1])
  if (!row) { console.error("error: retire: not in ledger: " + args[1]); process.exit(1) }
  const r = w.close(row[0])
  if (r.refused) { console.error("error: retire: FAILED to close " + row[0] + " (" + row[1] + ") — kept in ledger"); process.exit(1) }
  ledgers[scope] = ledgers[scope].filter((x) => x !== row)
  w.write("ledgers.json", ledgers)
  console.log(r.gone ? "retire: pane already gone, dropping ghost row (" + row[1] + ")" : "retire: closed " + row[0])
  process.exit(0)
}
w.log("shep stub: unsupported " + args.join(" "))
process.exit(2)
`

function stubs(dir: string): string {
  const bin = join(dir, "stubs")
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, "fake-world.cjs"), FAKE_WORLD)
  for (const [name, body] of [
    ["shep", SHEP],
    ["herdr", HERDR],
  ]) {
    writeFileSync(join(bin, name), `#!/usr/bin/env node\n${body}`)
    chmodSync(join(bin, name), 0o755)
  }
  // a test never runs a real kill
  writeFileSync(join(bin, "pkill"), "#!/bin/sh\nexit 1\n")
  chmodSync(join(bin, "pkill"), 0o755)
  return bin
}

type Stage = {
  dir: string
  state: string
  world: () => { panes: WorldPane[]; agents: { name: string; pane_id: string }[]; uncloseable: string[] }
  ledgers: () => Ledger
  calls: () => string[]
}

function stage(panes: WorldPane[], ledgers: Ledger, uncloseable: string[] = []): Stage {
  const dir = mkdtempSync(join(tmpdir(), "whl-k0001-"))
  const state = join(dir, "state")
  mkdirSync(state, { recursive: true })
  stubs(dir)
  const world = {
    panes,
    agents: panes.map((p) => ({ name: `agent-of-${p.pane_id}`, pane_id: p.pane_id })),
    uncloseable,
  }
  writeFileSync(join(state, "world.json"), JSON.stringify(world))
  writeFileSync(join(state, "ledgers.json"), JSON.stringify(ledgers))
  return {
    dir,
    state,
    world: () => JSON.parse(readFileSync(join(state, "world.json"), "utf8")),
    ledgers: () => JSON.parse(readFileSync(join(state, "ledgers.json"), "utf8")),
    calls: () => (readFileSync(join(state, "calls.log"), "utf8") as string).split("\n").filter(Boolean),
  }
}

// the fleet: two panes the way the fleet-tab path books them (label AND
// pane id on the record)
const PRINCIPLES = { label: "w-principles-x1", pane: "wK:p1Y5" }
const TESTS = { label: "w-tests-x1", pane: "wK:p1Y6" }

/** a running Job whose panes were born the way the rail books them (unit dirs under its run dir) */
function runningJob(holder: { pid: number | undefined }, panes: { label: string; pane: string }[], dir?: string) {
  const session = openSession({ cwd: HOME })
  // no `dir` = the door's own booking (runDir: true, …/jobs/<id>/run); a
  // `dir` = the records a jobless dir or a standalone orchestrator mints
  // over a working folder
  const job = createJob({ sid: session.id, stoodUpBy: "standalone", workflow: "fan-out", task: "keeper-0001: the abort census", ...(dir ? { dir } : { runDir: true }) })
  for (const p of panes) {
    const unit = join(job.dir, "units", p.label)
    mkdirSync(unit, { recursive: true })
    attachPane(job, { label: p.label, pane: p.pane, parent: "orchestrator", transcript: { tool: "opencode", cwd: unit, since: new Date().toISOString() } })
  }
  const rec = loadJob(session.id, job.id)!
  rec.state = "running"
  rec.pid = holder.pid
  saveJob(rec)
  return { session, job: rec, inRunDir: (p: { pane: string }) => ({ pane_id: p.pane, cwd: join(job.dir, "units", p.label) }) }
}

function abort(jobId: string, s: Stage, extra: NodeJS.ProcessEnv = {}) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AGENTIC_OS_HOME: HOME,
    AGENTIC_OS_NOTIFY: "0",
    SHEP_SCOPE: CALLER_SCOPE,
    STUB_STATE: s.state,
    // children are the stubs and node — never a real multiplexer
    PATH: `${join(s.dir, "stubs")}:${NODE_DIR}:/usr/bin:/bin`,
  }
  for (const k of ["HERDR_ENV", "HERDR_PANE_ID", "HERDR_TAB_ID", "HERDR_WORKSPACE_ID", "HERDR_SESSION", "AGENTIC_OS_JID"]) delete env[k]
  return spawnSync(process.execPath, ["--experimental-strip-types", BIN, "abort", jobId], { cwd: ROOT, encoding: "utf8", env: { ...env, ...extra }, timeout: 60_000 })
}

// a REAL live holder for the kill arm: a long-lived node child
function liveHolder() {
  return spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
}

const STRANGER: WorldPane = { pane_id: "wJ:p2", cwd: "/Users/someone/project" }

test("kill arm — a row in ANOTHER scope's ledger closes through that scope (the 2026-12-10 receipt)", (t) => {
  const holder = liveHolder()
  t.after(() => holder.kill(9))
  const { session, job, inRunDir } = runningJob(holder, [PRINCIPLES, TESTS])
  // the fleet's rows live in the levy pane's scope; the caller's is empty
  const s = stage(
    [inRunDir(PRINCIPLES), inRunDir(TESTS), STRANGER],
    { [CALLER_SCOPE]: [], [FLEET_SCOPE]: [["wK:p1Y5", "w-principles-x1", "2026-12-10T16:20:04+0800"], ["wK:p1Y6", "w-tests-x1", "2026-12-10T16:20:10+0800"]] },
  )
  t.after(() => rmSync(s.dir, { recursive: true, force: true }))
  const r = abort(job.id, s)

  assert.deepEqual(s.world().panes.map((p) => p.pane_id), [STRANGER.pane_id], "no pane of the Job remains in herdr's census; the stranger stays")
  assert.deepEqual(s.world().agents.map((a) => a.pane_id), [STRANGER.pane_id], "no agent session of the Job remains")
  const after = loadJob(session.id, job.id)!
  assert.equal(after.state, "aborted")
  assert.ok(after.panes.every((p) => p.died), "a booked death follows the receipt")
  assert.equal(after.abort?.panesRemaining, 0)
  assert.equal(r.status, 0, `abort exits 0 — every pane closed\n${r.stderr}`)
  assert.doesNotMatch(r.stderr, /STILL LIVE/)
  assert.deepEqual(s.ledgers()[FLEET_SCOPE], [], "the row died with its pane — no ghost left in the fleet's own ledger")
  assert.ok(s.calls().includes("shep retire wK:p1Y5 @wJ-p3J"), `the row's own scope answered:\n${s.calls().join("\n")}`)
})

test("kill arm — no ledger row anywhere: herdr's census is the address book, and an unbooked pane in the run dir dies too", (t) => {
  const holder = liveHolder()
  t.after(() => holder.kill(9))
  const { session, job, inRunDir } = runningJob(holder, [PRINCIPLES])
  const stray = { pane_id: "wK:p1Y7", cwd: join(job.dir, "units", "w-momentum-x1") } // a birth the orchestrator never attached
  mkdirSync(stray.cwd, { recursive: true })
  const s = stage([inRunDir(PRINCIPLES), stray, STRANGER], { [CALLER_SCOPE]: [], [FLEET_SCOPE]: [] })
  t.after(() => rmSync(s.dir, { recursive: true, force: true }))
  const r = abort(job.id, s)

  assert.deepEqual(s.world().panes.map((p) => p.pane_id), [STRANGER.pane_id], "the booked pane and the unbooked straggler are gone; the stranger stays")
  assert.deepEqual(s.world().agents.map((a) => a.name), [`agent-of-${STRANGER.pane_id}`], "no agent session of the Job remains")
  const after = loadJob(session.id, job.id)!
  assert.ok(after.panes.every((p) => p.died), "a booked death follows the receipt")
  assert.equal(after.abort?.panesRemaining, 0)
  assert.equal(r.status, 0, r.stderr)
  const calls = s.calls()
  assert.ok(calls.includes("herdr pane close wK:p1Y5"), `the booked pane closed through herdr itself:\n${calls.join("\n")}`)
  assert.ok(calls.includes("herdr pane close wK:p1Y7"), `the unbooked pane closed too:\n${calls.join("\n")}`)
  assert.ok(!calls.some((c) => c.includes(STRANGER.pane_id) && c.includes("close")), "a pane that is not the Job's is never touched")
})

test("decline arm — a parked Job's straggler dies with the abort too (every door)", (t) => {
  const { session, job, inRunDir } = runningJob({ pid: undefined }, [PRINCIPLES])
  const rec = loadJob(session.id, job.id)!
  rec.state = "orphaned" // the orchestrator died; its pane lived on
  saveJob(rec)
  const s = stage([inRunDir(PRINCIPLES), STRANGER], { [CALLER_SCOPE]: [], [FLEET_SCOPE]: [] })
  t.after(() => rmSync(s.dir, { recursive: true, force: true }))
  const r = abort(job.id, s)

  assert.deepEqual(s.world().panes.map((p) => p.pane_id), [STRANGER.pane_id], "the straggler is gone")
  const after = loadJob(session.id, job.id)!
  assert.equal(after.abort?.reason, "declined by user")
  assert.equal(after.abort?.panesRemaining, 0, "panesRemaining counts what the pass could not close")
  assert.ok(after.panes.every((p) => p.died))
  assert.equal(r.status, 0, r.stderr)
})

test("a pane that truly could not be closed is NOT booked dead — named, with the command that still can, exit 1", (t) => {
  const holder = liveHolder()
  t.after(() => holder.kill(9))
  const { session, job, inRunDir } = runningJob(holder, [PRINCIPLES])
  const s = stage([inRunDir(PRINCIPLES)], { [CALLER_SCOPE]: [], [FLEET_SCOPE]: [] }, ["wK:p1Y5"])
  t.after(() => rmSync(s.dir, { recursive: true, force: true }))
  const r = abort(job.id, s)

  assert.deepEqual(s.world().panes.map((p) => p.pane_id), ["wK:p1Y5"], "premise: the pane survived every door")
  const after = loadJob(session.id, job.id)!
  assert.equal(after.panes[0].died, undefined, "the record must not lie — an unbooked death")
  assert.equal(after.abort?.panesRemaining, 1)
  assert.equal(r.status, 1, "non-zero, and only now")
  assert.match(r.stderr, /wK:p1Y5.*STILL LIVE/)
  assert.match(r.stderr, /herdr pane close wK:p1Y5/)
})

test("a working folder a record carries is never a census root — only the Job's OWN run dir is", (t) => {
  const holder = liveHolder()
  t.after(() => holder.kill(9))
  // the record a jobless dir or a standalone orchestrator mints: job.dir
  // is a folder people keep panes in
  const work = join(HOME, "some", "project")
  mkdirSync(work, { recursive: true })
  const { session, job, inRunDir } = runningJob(holder, [PRINCIPLES], work)
  const mine: WorldPane = { pane_id: "wJ:p9", cwd: work } // the person's own pane, standing in that folder
  const s = stage([inRunDir(PRINCIPLES), mine], { [CALLER_SCOPE]: [], [FLEET_SCOPE]: [] })
  t.after(() => rmSync(s.dir, { recursive: true, force: true }))
  const r = abort(job.id, s)

  assert.deepEqual(s.world().panes.map((p) => p.pane_id), [mine.pane_id], "the booked pane closed; the pane in the working folder is not the Job's to close")
  const after = loadJob(session.id, job.id)!
  assert.equal(after.state, "aborted")
  assert.equal(after.abort?.panesRemaining, 0)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(ownsRunDir(after), false, "premise: this record's dir is no …/jobs/<id>/run")
})

test("the pane the verb runs in is never closed — abort from inside one of the Job's own panes", (t) => {
  const holder = liveHolder()
  t.after(() => holder.kill(9))
  const { session, job, inRunDir } = runningJob(holder, [PRINCIPLES, TESTS])
  const s = stage(
    [inRunDir(PRINCIPLES), inRunDir(TESTS)],
    { [CALLER_SCOPE]: [], [FLEET_SCOPE]: [["wK:p1Y5", PRINCIPLES.label, "2026-12-10T16:20:04+0800"], ["wK:p1Y6", TESTS.label, "2026-12-10T16:20:10+0800"]] },
  )
  t.after(() => rmSync(s.dir, { recursive: true, force: true }))
  // the agent in wK:p1Y5 runs the abort on its own Job
  const r = abort(job.id, s, { HERDR_ENV: "1", HERDR_PANE_ID: PRINCIPLES.pane })

  assert.deepEqual(s.world().panes.map((p) => p.pane_id), [PRINCIPLES.pane], "the sibling closed; the caller's own pane is still standing")
  const after = loadJob(session.id, job.id)!
  assert.equal(after.state, "aborted", "the verb finished — it did not die closing the pane it runs in")
  assert.equal(after.panes.find((p) => p.label === TESTS.label)?.died !== undefined, true)
  assert.equal(after.panes.find((p) => p.label === PRINCIPLES.label)?.died, undefined, "the caller's own pane is honestly still alive on the record")
  assert.equal(after.abort?.panesRemaining, 1)
  assert.equal(r.status, 1, "a pane of the Job remains — non-zero, and only now")
  assert.match(r.stderr, /wK:p1Y5.*STILL LIVE/)
  assert.match(r.stderr, /herdr pane close wK:p1Y5/)
  assert.ok(!s.calls().includes("shep retire wK:p1Y5 @wJ-p3J"), "no door was even tried on the caller's own pane")
})

// --- the close pass itself: which door, in what order ------------------------

type Live = Set<string>

/** a shep with scoped ledgers over the same live set the herdr fake lists */
function fakeShep(ledgers: Record<string, [string, string][]>, live: Live, calls: string[]): PaneRunner {
  return (args, env) => {
    const scope = env?.SHEP_SCOPE ?? CALLER_SCOPE
    calls.push(`shep ${args.join(" ")} @${scope}`)
    if (args[0] === "retire") {
      const row = (ledgers[scope] ?? []).find((r) => r[0] === args[1] || r[1] === args[1])
      if (!row) return { status: 1, stdout: "", stderr: `error: retire: not in ledger: ${args[1]}` }
      ledgers[scope] = ledgers[scope].filter((r) => r !== row)
      live.delete(row[0])
      return { status: 0, stdout: "retire: closed", stderr: "" }
    }
    if (args[0] === "prune") return { status: 0, stdout: "", stderr: "" }
    if (args[0] === "status") {
      const out: string[] = []
      for (const [s, rows] of Object.entries(ledgers)) {
        if (rows.length === 0) continue
        out.push(`scope: ${s} (MASTER PANE DEAD — orphaned; adopt: shep adopt ${s}) — ${rows.length} tracked`, "name  pane  state  since")
        for (const [pane, label] of rows) out.push(`${label}  ${pane}  -  2026-12-10T16:20:04+0800`)
      }
      out.push("status: 1 tracked (12 scopes; 48 empty hidden)")
      return { status: 0, stdout: out.join("\n"), stderr: "" }
    }
    return { status: 2, stdout: "", stderr: "usage" }
  }
}

function fakeHerdr(live: Set<string>, calls: string[], opts: { refuses?: Set<string>; down?: boolean } = {}): PaneRunner {
  return (args) => {
    calls.push(`herdr ${args.join(" ")}`)
    if (opts.down) return { status: 1, stdout: "", stderr: "herdr: server down" }
    if (args[0] === "pane" && args[1] === "list") {
      return { status: 0, stdout: JSON.stringify({ result: { panes: [...live].map((pane_id) => ({ pane_id, cwd: "/elsewhere" })) } }), stderr: "" }
    }
    if (args[0] === "pane" && args[1] === "close") {
      if (opts.refuses?.has(args[2])) return { status: 1, stdout: "", stderr: JSON.stringify({ error: { code: "close_refused" } }) }
      live.delete(args[2])
      return { status: 0, stdout: "{}", stderr: "" }
    }
    return { status: 0, stdout: "{}", stderr: "" }
  }
}

test("the ladder, pinned: caller scope → prune+retry → the row's own scope; herdr is only read", () => {
  const live: Live = new Set(["wK:p1Y5", "wJ:p2"])
  const calls: string[] = []
  const r = retirePanesVerified(["w-principles-x1"], fakeShep({ [FLEET_SCOPE]: [["wK:p1Y5", "w-principles-x1"]] }, live, calls), {
    panes: [{ label: "w-principles-x1", pane: "wK:p1Y5" }],
    herdr: fakeHerdr(live, calls),
  })
  assert.deepEqual(r.closed, ["w-principles-x1"])
  assert.deepEqual(r.refused, [])
  assert.deepEqual(live, new Set(["wJ:p2"]), "the pane is gone from the census; the stranger is not")
  assert.deepEqual(
    calls,
    // the census opens the pass (the list of what is alive) and closes it
    // (the receipt); the address book is read once, on the refusal
    ["herdr pane list", "shep retire w-principles-x1 @whl-test", "shep prune @whl-test", "shep retire w-principles-x1 @whl-test", "shep status --all @whl-test", "shep retire wK:p1Y5 @wJ-p3J", "herdr pane list"],
    "the retire that lands carries the row's scope; herdr is only read",
  )
})

test("the common path stays the common path — a clean retire reads no address book and closes no pane by hand", () => {
  const live: Live = new Set(["wK:p1Y5", "wJ:p2"])
  const calls: string[] = []
  const r = retirePanesVerified(["w-a-x3", "w-b-x4"], fakeShep({ [CALLER_SCOPE]: [["wK:p1Y5", "w-a-x3"], ["wK:p1Y6", "w-b-x4"]] }, live, calls), {
    panes: [{ label: "w-a-x3", pane: "wK:p1Y5" }, { label: "w-b-x4", pane: "wK:p1Y6" }],
    herdr: fakeHerdr(live, calls),
  })
  assert.deepEqual(r.closed, ["w-a-x3", "w-b-x4"])
  assert.deepEqual(r.refused, [])
  assert.deepEqual(calls, ["herdr pane list", "shep retire w-a-x3 @whl-test", "shep retire w-b-x4 @whl-test", "herdr pane list"])
})

test("a refused pane with a booked pane id and no row anywhere closes through herdr itself", () => {
  const live: Live = new Set(["wK:p1Y5"])
  const calls: string[] = []
  const r = retirePanesVerified(["w-principles-x1"], fakeShep({}, live, calls), { panes: [{ label: "w-principles-x1", pane: "wK:p1Y5" }], herdr: fakeHerdr(live, calls) })
  assert.deepEqual(r.closed, ["w-principles-x1"])
  assert.deepEqual(live, new Set())
  assert.ok(calls.includes("herdr pane send-keys wK:p1Y5 ctrl+c ctrl+c"), "the agent is interrupted first — shep's own retire order")
  assert.ok(calls.includes("herdr pane close wK:p1Y5"))
})

test("a pane herdr still lists after a 'successful' retire is refused — the census is the receipt", () => {
  const live: Live = new Set(["wK:p1Y5"])
  const calls: string[] = []
  const lyingShep: PaneRunner = (args, env) => {
    calls.push(`shep ${args.join(" ")} @${env?.SHEP_SCOPE ?? CALLER_SCOPE}`)
    return args[0] === "retire" ? { status: 0, stdout: "retire: closed", stderr: "" } : { status: 0, stdout: "", stderr: "" }
  }
  const r = retirePanesVerified(["w-principles-x1"], lyingShep, { panes: [{ label: "w-principles-x1", pane: "wK:p1Y5" }], herdr: fakeHerdr(live, calls, { refuses: new Set(["wK:p1Y5"]) }) })
  assert.deepEqual(r.closed, [])
  assert.equal(r.refused.length, 1)
  assert.equal(r.refused[0].pane, "wK:p1Y5")
  assert.equal(r.refused[0].fix, "herdr pane close wK:p1Y5", "the line names the pane and the command that still can")
})

test("a shep-spawn pane — a label only on the record — closes through its row's scope, and the row's pane id verifies it", () => {
  const live: Live = new Set(["wK:p1Y5"])
  const calls: string[] = []
  const r = retirePanesVerified(["w-x1"], fakeShep({ [FLEET_SCOPE]: [["wK:p1Y5", "w-x1"]] }, live, calls), { panes: [{ label: "w-x1" }], herdr: fakeHerdr(live, calls) })
  assert.deepEqual(r.closed, ["w-x1"])
  assert.deepEqual(r.refused, [])
  assert.deepEqual(live, new Set())
  assert.ok(calls.includes("shep retire wK:p1Y5 @wJ-p3J"), "the row's pane is the address; the caller's ledger never had the label")
})

test("a label with no address at all closes once the pass has emptied the Job's run dir", () => {
  const run = "/job/run"
  const live: Live = new Set(["wK:p9"]) // a straggler standing in the run dir, never booked
  const calls: string[] = []
  const herdr: PaneRunner = (args) => {
    calls.push(`herdr ${args.join(" ")}`)
    if (args[0] === "pane" && args[1] === "list") {
      return { status: 0, stdout: JSON.stringify({ result: { panes: [...live].map((pane_id) => ({ pane_id, cwd: join(run, "units", "u9") })) } }), stderr: "" }
    }
    if (args[0] === "pane" && args[1] === "close") live.delete(args[2])
    return { status: 0, stdout: "{}", stderr: "" }
  }
  const r = retirePanesVerified(["w-x1"], fakeShep({}, live, calls), { panes: [{ label: "w-x1" }], herdr, under: run })
  assert.deepEqual(r.closed, ["wK:p9", "w-x1"], "the straggler closed by its pane id, the address-less label on the emptied census")
  assert.deepEqual(r.refused, [])
  assert.deepEqual(live, new Set())
})

test("…and stays refused while a pane of the run dir outlives the pass — never a quiet booking", () => {
  const run = "/job/run"
  const live: Live = new Set(["wK:p9"])
  const calls: string[] = []
  const herdr = fakeHerdr(live, calls, { refuses: new Set(["wK:p9"]) })
  const list: PaneRunner = (args) =>
    args[0] === "pane" && args[1] === "list"
      ? { status: 0, stdout: JSON.stringify({ result: { panes: [...live].map((pane_id) => ({ pane_id, cwd: join(run, "units", "u9") })) } }), stderr: "" }
      : herdr(args)
  const r = retirePanesVerified(["w-x1"], fakeShep({}, live, calls), { panes: [{ label: "w-x1" }], herdr: list, under: run })
  assert.deepEqual(r.closed, [])
  assert.deepEqual(
    r.refused.map((x) => x.label),
    ["wK:p9", "w-x1"],
  )
  assert.match(r.refused[1].why, /no pane id booked and no ledger row in any scope/)
})

test("a receipt the census contradicts gets herdr's own door once — then the census decides", () => {
  const live: Live = new Set(["wK:p1Y5"])
  const calls: string[] = []
  // shep answers 0 and closes nothing (a same-named row in the caller's
  // scope, a lost ledger — the receipt says closed, the census disagrees)
  const lyingShep: PaneRunner = (args) => {
    calls.push(`shep ${args.join(" ")}`)
    return args[0] === "retire" ? { status: 0, stdout: "retire: closed", stderr: "" } : { status: 0, stdout: "", stderr: "" }
  }
  const r = retirePanesVerified(["w-principles-x1"], lyingShep, { panes: [{ label: "w-principles-x1", pane: "wK:p1Y5" }], herdr: fakeHerdr(live, calls) })
  assert.deepEqual(r.closed, ["w-principles-x1"])
  assert.deepEqual(live, new Set())
  assert.ok(calls.includes("herdr pane close wK:p1Y5"))
})

test("both spellings of a symlinked run dir count (macOS /var → /private/var)", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "whl-k0001-link-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  mkdirSync(join(tmp, "real", "run", "units", "u1"), { recursive: true })
  symlinkSync(join(tmp, "real"), join(tmp, "link"))
  // the record holds the symlink spelling; the census reports the real one
  const live: Live = new Set(["wK:p1"])
  const herdr: PaneRunner = (args) => {
    if (args[0] === "pane" && args[1] === "list") {
      return { status: 0, stdout: JSON.stringify({ result: { panes: [...live].map((pane_id) => ({ pane_id, cwd: join(tmp, "real", "run", "units", "u1") })) } }), stderr: "" }
    }
    if (args[0] === "pane" && args[1] === "close") live.delete(args[2])
    return { status: 0, stdout: "{}", stderr: "" }
  }
  const r = retirePanesVerified([], () => ({ status: 1, stdout: "", stderr: "not in ledger" }), { herdr, under: join(tmp, "link", "run") })
  assert.deepEqual(r.closed, ["wK:p1"], "a pane in the Job's run dir is the Job's, however the path is spelled")
})

test("the caller's own pane is never closed — it comes back named", () => {
  const live: Live = new Set(["wK:p1Y5", "wK:p1Y6"])
  const calls: string[] = []
  const r = retirePanesVerified(
    ["w-principles-x1", "w-tests-x1"],
    fakeShep({ [FLEET_SCOPE]: [["wK:p1Y5", "w-principles-x1"], ["wK:p1Y6", "w-tests-x1"]] }, live, calls),
    { panes: [{ label: "w-principles-x1", pane: "wK:p1Y5" }, { label: "w-tests-x1", pane: "wK:p1Y6" }], herdr: fakeHerdr(live, calls), keep: "wK:p1Y5" },
  )
  assert.deepEqual(r.closed, ["w-tests-x1"])
  assert.equal(r.refused[0]?.pane, "wK:p1Y5")
  assert.equal(r.refused[0]?.fix, "herdr pane close wK:p1Y5")
  assert.deepEqual(live, new Set(["wK:p1Y5"]))
  assert.ok(!calls.includes("shep retire wK:p1Y5 @wJ-p3J"), "no door is tried on the caller's own pane")
})

test("only the Job's OWN run dir is a census root (store.ownsRunDir)", () => {
  const session = openSession({ cwd: HOME })
  const own = createJob({ sid: session.id, stoodUpBy: "standalone", workflow: "fan-out", task: "door-booked", runDir: true })
  const working = createJob({ sid: session.id, stoodUpBy: "standalone", workflow: "fan-out", task: "over a working folder", dir: join(HOME, "some", "project") })
  assert.equal(ownsRunDir(own), true, "the door's booking: …/jobs/<id>/run")
  assert.equal(ownsRunDir(working), false, "a record minted over a working folder never makes it a census root")
  assert.equal(ownsRunDir({ id: "j-x", dir: "" }), false, "no dir, no root")
})

test("herdr unreadable: the pass falls back to the tools' own receipts and never throws", () => {
  const live: Live = new Set()
  const calls: string[] = []
  const r = retirePanesVerified(["w-a-x3", "w-b-x4"], fakeShep({ [CALLER_SCOPE]: [["wK:p1Y5", "w-a-x3"]] }, live, calls), {
    panes: [{ label: "w-a-x3", pane: "wK:p1Y5" }, { label: "w-b-x4" }],
    herdr: fakeHerdr(live, calls, { down: true }),
  })
  assert.deepEqual(r.closed, ["w-a-x3"], "a clean retire needs no census")
  assert.equal(r.refused.length, 1, "a refusal with no census to overrule it stays refused")
  assert.equal(r.refused[0].label, "w-b-x4")
  assert.match(r.refused[0].why, /not in ledger/)
})

test("the address book is scoped, and a known pane id is matched by pane — never a same-named label in a stranger's fleet", () => {
  const live: Live = new Set(["wK:p1Y5", "wR:pNG"])
  const calls: string[] = []
  // a row with OUR label on ANOTHER pane (an older run re-used the name):
  // the booked pane id must not be re-addressed to it
  const r = retirePanesVerified(["w-principles-x1"], fakeShep({ [FLEET_SCOPE]: [["wR:pNG", "w-principles-x1"]] }, live, calls), {
    panes: [{ label: "w-principles-x1", pane: "wK:p1Y5" }],
    herdr: fakeHerdr(live, calls),
  })
  assert.deepEqual(r.closed, ["w-principles-x1"])
  assert.deepEqual(live, new Set(["wR:pNG"]), "the stranger's same-named pane lives; ours closed by its own id")
  assert.ok(!calls.includes("shep retire wR:pNG @wJ-p3J"))
  assert.ok(calls.includes("herdr pane close wK:p1Y5"))
})

test("cleanup: the temp home is disposable", () => {
  rmSync(HOME, { recursive: true, force: true })
})
