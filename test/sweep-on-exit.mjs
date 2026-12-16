// the cleaner at EVERY end (momentum-3105, the 2026-11-04 burst
// receipt): the lane-final sweep only runs after the FULL npm test —
// a single-file run ended with no teardown at all, its orphaned
// watcher lost its fake clock and fake phone with the deleted
// sandbox, rode a REAL clock for 2h, and DMed a human. Loaded via
// --import into every test process (npm test and npm run test:one);
// each process sweeps at ITS exit. Killed: world-gone orphans (the
// 2h bombs) and OLD fixture orphans (a crash's leftover). Spared:
// anything with a live spawner (a sibling mid-shift — the minting
// door itself exits at spawn, so a live commission's watcher is an
// orphan BY DESIGN; the momentum-908 receipt) and young fixture
// orphans (a legit watcher still working its bounded seconds). A run
// that dies without an end (SIGKILL) fires no hook — the NEXT run's
// exit pass reaps its aged orphans.
import { readdirSync, readFileSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { homeRoot } from "../src/core/home.ts"
import { sweepZombies } from "./sweep-zombie-watchers.mjs"

// the store-leak check (2026-12-10 census): a test process may not add
// session or job records to the REAL store. SEEN: records that appear
// under <real>/sessions while this process lived, when their world sits
// under the system tmpdir (the fixture rule src/doors/watcher-sweep.ts
// uses). NOT SEEN: a test whose world is outside tmpdir (announced as
// store-growth, not counted), appends to existing records, ledger /
// kill-log / spool rows, a writer that outlives the process, a SIGKILLed
// run, an unreadable real store (any read error but ENOENT leaves
// nothing to compare). NOT ATTRIBUTED: the store is read, not the writer
// — a record a CONCURRENT lane books while this process lived fails THIS
// run too (the message's "or a concurrent lane"). PROVEN FIRING by
// test/sweep-on-exit.test.ts: a fixture books a job record under a fake
// HOME, and its run exits 1.
const exported = process.env.AGENTIC_OS_HOME
delete process.env.AGENTIC_OS_HOME
const realHome = homeRoot()
if (exported !== undefined) process.env.AGENTIC_OS_HOME = exported

function realRecords() {
  const root = join(realHome, "sessions")
  const out = new Set()
  for (const sid of readdirSync(root, { withFileTypes: true })) {
    if (!sid.isDirectory()) continue
    out.add(sid.name)
    try {
      for (const jid of readdirSync(join(root, sid.name, "jobs"))) out.add(`${sid.name}/${jid}`)
    } catch {
      /* no jobs dir */
    }
  }
  return out
}
const read = () => {
  try {
    return realRecords()
  } catch (err) {
    // no real store yet: a leak creates it. Unreadable: nothing to compare against
    return err.code === "ENOENT" ? new Set() : null
  }
}
const jsonAt = (path) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return {}
  }
}
function worldOf(record) {
  const [sid, jid] = record.split("/")
  const base = join(realHome, "sessions", sid)
  const world = String(jsonAt(join(base, "session.json")).cwd) // a booking's world is its session's cwd
  const job = jid ? jsonAt(join(base, "jobs", jid, "job.json")) : null
  return [job ? `task=${String(job.task).split("\n")[0]} dir=${job.dir}` : `cwd=${world}`, world]
}
const TMP = [tmpdir(), realpathSync(tmpdir())].map((t) => t.replace(/\/+$/, ""))
const inTmp = (world) => TMP.some((t) => String(world) === t || String(world).startsWith(`${t}/`))

const before = read()

process.on("exit", () => {
  try {
    sweepZombies({ spareInFlight: true, actor: "exit-pass" })
  } catch {
    // never fail a test run for its own cleanup
  }
  const after = read()
  const added = after && before ? [...after].filter((r) => !before.has(r)) : []
  if (added.length === 0) return
  const rows = added.map((r) => [r, ...worldOf(r)])
  const leaks = rows.filter(([, , world]) => inTmp(world))
  const head = leaks.length > 0 ? leaks : rows
  console.error(
    leaks.length > 0
      ? `store-leak: ${leaks.length} test record(s) appeared in the real store while this test process ran — this file, or a concurrent lane, books without an isolated AGENTIC_OS_HOME (${realHome})`
      : "store-growth (not counted — a real commission booked meanwhile, or a test whose world sits outside the system tmpdir):",
  )
  for (const [r, text] of head.slice(0, 5)) console.error(`  ${r}  ${text}`)
  if (head.length > 5) console.error(`  … and ${head.length - 5} more`)
  if (leaks.length > 0) process.exitCode = 1
})
