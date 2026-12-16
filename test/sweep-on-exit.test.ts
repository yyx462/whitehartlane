// sweep-on-exit's store-leak check, proven to FIRE.
//
// The guard (test/sweep-on-exit.mjs, --import'ed by npm test and npm run
// test:one) fails a test process that ADDED a session or job record under
// <real>/sessions while it lived. Until this file the lane held only the
// quiet half (a clean run adds nothing); nothing held the loud half —
// that a NEW leaking test turns its own run red. The 21003 leak was
// exactly that: a passing test that booked one `running` job with no
// process and no panes, on every run.
//
// So this runs the lane's own invocation in a child —
//   node --import ./test/sweep-on-exit.mjs --test <fixture>
// — with a fixture that books such a record at homeRoot(), and reads
// what came back. Two facts keep the verdict on the guard: the fixture's
// own test runs to its end (it drops a marker), and a control run of the
// SAME fixture without the --import is a green run — the leak alone
// fails nothing.
//
// NEVER THE REAL STORE (hard rule): the guard finds the real home by
// unsetting AGENTIC_OS_HOME and calling homeRoot() (src/core/home.ts),
// which falls back to os.homedir() — which reads $HOME. So the child
// gets HOME = a temp dir and no AGENTIC_OS_HOME: its guard watches the
// fake store, the fixture books there, and the test asserts the store
// the guard NAMES is that fake one — and that the real store never got
// the record.
//
// Node's part, measured on v26.8.1 (--test-isolation=process): the
// runner forwards --import to the per-file process and never loads it
// itself, so the guard that fires is the fixture's own; a passing test
// whose exit hook sets process.exitCode = 1 is reported as the FILE
// failing ('test failed') and the runner exits 1; the file process's
// stderr resurfaces on the runner's STDOUT — hence output = stdout +
// stderr below.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { pathToFileURL } from "node:url"
import { homeRoot } from "../src/core/home.ts"

const ROOT = join(import.meta.dirname, "..")
const GUARD = "./test/sweep-on-exit.mjs" // the lane's spelling, relative to ROOT

// the store THIS process's guard watches — its own resolution (unset
// AGENTIC_OS_HOME, call homeRoot(), put it back)
const exported = process.env.AGENTIC_OS_HOME
delete process.env.AGENTIC_OS_HOME
const REAL = homeRoot()
if (exported !== undefined) process.env.AGENTIC_OS_HOME = exported

// unique per run: a name this run plants can never be a record that was
// already in the real store
const tag = randomUUID().slice(0, 8)
const SID = `s-store-leak-${tag}`
const JID = `j-store-leak-${tag}`
const SEED = `s-booked-before-${tag}` // in the store before the child starts
// a fixture's world — under the system tmpdir, the rule the guard counts by; never created
const WORLD = join(tmpdir(), `whl-store-leak-world-${tag}`)

// the "new leaking test": a passing test that books one running job
// record at homeRoot(), in the real booking's shape (sessions/<sid>/
// session.json, sessions/<sid>/jobs/<jid>/job.json), with no isolated
// AGENTIC_OS_HOME. Generated into a temp dir on purpose: committed as a
// *.test.ts it would be swept into the full lane's glob and BE the leak.
// It drops `completed` as its last act, so a run that reached it booked
// everything it was going to.
const leakyFixture = (completed: string): string => `
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { homeRoot } from ${JSON.stringify(pathToFileURL(join(ROOT, "src", "core", "home.ts")).href)}

test("books a job record at homeRoot()", () => {
  const session = join(homeRoot(), "sessions", ${JSON.stringify(SID)})
  mkdirSync(join(session, "jobs", ${JSON.stringify(JID)}), { recursive: true })
  writeFileSync(join(session, "session.json"), JSON.stringify({ id: ${JSON.stringify(SID)}, cwd: ${JSON.stringify(WORLD)} }))
  writeFileSync(
    join(session, "jobs", ${JSON.stringify(JID)}, "job.json"),
    JSON.stringify({ id: ${JSON.stringify(JID)}, sid: ${JSON.stringify(SID)}, task: "store-leak guard proof", dir: ${JSON.stringify(WORLD)}, state: "running", panes: [] }),
  )
  writeFileSync(${JSON.stringify(completed)}, "")
})
`

const SCRATCH = mkdtempSync(join(tmpdir(), "whl-store-leak-guard-"))
test.after(() => rmSync(SCRATCH, { recursive: true, force: true }))

// one run of the leaky fixture in its own fake HOME. The disk default
// (ADR 0011) is spelled here because a record must already sit in the
// store when the child's guard takes its first read.
function runFixture(guarded: boolean): { status: number | null; output: string; fakeStore: string; completed: boolean } {
  const dir = join(SCRATCH, guarded ? "guarded" : "control")
  const home = join(dir, "home")
  const fakeStore = join(home, ".local", "share", "whitehartlane")
  // a record booked before the child starts: the guard must DIFF, not
  // just notice that a store exists
  mkdirSync(join(fakeStore, "sessions", SEED), { recursive: true })
  writeFileSync(join(fakeStore, "sessions", SEED, "session.json"), JSON.stringify({ id: SEED, cwd: WORLD }))
  const marker = join(dir, "completed")
  const fixture = join(dir, "leaky-fixture.mjs")
  writeFileSync(fixture, leakyFixture(marker))

  // the lane's invocation in the lane's environment, minus the identity:
  // HOME is the fake one and AGENTIC_OS_HOME is gone, so homeRoot() in
  // the child cannot resolve to the real store
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home }
  delete env.AGENTIC_OS_HOME
  delete env.NODE_TEST_CONTEXT // a nested runner is a top-level runner, not this run's child-v8 context
  const argv = ["--experimental-strip-types", ...(guarded ? ["--import", GUARD] : []), "--test", fixture]
  const run = spawnSync(process.execPath, argv, { cwd: ROOT, encoding: "utf8", env, timeout: 60_000 })
  assert.equal(run.error, undefined, `the ${guarded ? "guarded" : "control"} run did not finish: ${run.error}`)
  return { status: run.status, output: `${run.stdout}${run.stderr}`, fakeStore, completed: existsSync(marker) }
}

test("the store-leak guard turns a test file that booked a job record into a failed run", () => {
  // the discriminator: without the guard, the same leaky fixture is a green run
  const control = runFixture(false)
  assert.ok(control.completed, `control: the fixture's test must run to its end; output:\n${control.output}`)
  assert.equal(control.status, 0, `control: the leak alone must pass; output:\n${control.output}`)
  assert.doesNotMatch(control.output, /store-leak|store-growth/, "control: nothing is loaded that could report")

  const guarded = runFixture(true)
  assert.ok(guarded.completed, `guarded: the fixture's test must run to its end here too; output:\n${guarded.output}`)
  assert.notEqual(guarded.status, 0, "the guard must fail the run; output:\n" + guarded.output)

  // 2 = the session dir and the job dir: every record the fixture added
  const message = guarded.output.split("\n").find((line) => line.startsWith("store-leak: "))
  assert.ok(message, `the guard's message must lead a line; output:\n${guarded.output}`)
  assert.match(message, /^store-leak: 2 test record\(s\) appeared in the real store while this test process ran/)
  // the store it names is the fake one — the guard watched the fake HOME, never the real store
  assert.ok(message.endsWith(`(${guarded.fakeStore})`), `the guard must name the fake store; got: ${message}`)

  // the message names what leaked — and not the record that was already there
  assert.ok(guarded.output.includes(`\n  ${SID}  cwd=`), `the session must be named; output:\n${guarded.output}`)
  assert.ok(guarded.output.includes(`\n  ${SID}/${JID}  task=`), `the job must be named; output:\n${guarded.output}`)
  assert.ok(!guarded.output.includes(SEED), `a record booked before the child started is not a leak; output:\n${guarded.output}`)

  // never the real store: the booking landed in the fake store the guard watched…
  assert.ok(existsSync(join(guarded.fakeStore, "sessions", SID, "jobs", JID, "job.json")), "the fixture must book into the fake store")
  // …and the real one never saw it
  assert.equal(existsSync(join(REAL, "sessions", SID)), false, `the proof must never write into the real store (${REAL})`)
})
