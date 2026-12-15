// driver-lease — one driver per home, answered from a file. A dead or
// wedged driver's claim is not a driver; a live one's is never taken.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

const HOME = mkdtempSync(join(tmpdir(), "whl-driver-lease-"))
process.env.AGENTIC_OS_HOME = HOME
const {
  DRIVER_STALE_MS,
  claimDriver,
  driverLeasePath,
  ensureDriver,
  liveDriver,
  readDriverLease,
  releaseDriver,
  renewDriver,
} = await import("../../src/adapters/driver-lease.ts")
const { writeFileSync } = await import("node:fs")

test.after(() => rmSync(HOME, { recursive: true, force: true }))

const ME = process.pid
const ISO = (msAgo: number) => new Date(Date.now() - msAgo).toISOString()

test("no claim means no driver; a claim is won by creating the file", () => {
  assert.equal(liveDriver(), null)
  assert.equal(claimDriver(ME), true)
  assert.equal(readDriverLease()?.pid, ME)
})

test("a live driver's claim is never taken — by a second start or by the same pid", () => {
  assert.equal(claimDriver(ME), false)
  assert.equal(claimDriver(ME + 1), false)
  assert.equal(liveDriver()?.pid, ME)
})

test("the heartbeat renews the claim, and refuses once the file names another pid", () => {
  const beat = new Date(Date.now() - 5_000)
  assert.equal(renewDriver(ME, beat), true)
  assert.equal(readDriverLease()?.renewed, beat.toISOString())
  writeFileSync(driverLeasePath(), JSON.stringify({ pid: ME + 1, started: ISO(99_000), renewed: ISO(0) }))
  assert.equal(renewDriver(ME), false, "someone took the home — this driver must stop")
})

test("a claim older than the stale window is not a driver, even with a live pid", () => {
  writeFileSync(driverLeasePath(), JSON.stringify({ pid: ME, started: ISO(99_000), renewed: ISO(DRIVER_STALE_MS + 1_000) }))
  assert.equal(liveDriver(), null)
  assert.equal(claimDriver(ME), true, "a stale claim is taken over")
})

test("a claim naming a dead pid is not a driver", () => {
  const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid!
  writeFileSync(driverLeasePath(), JSON.stringify({ pid: dead, started: ISO(1_000), renewed: ISO(0) }))
  assert.equal(liveDriver(), null)
  assert.equal(claimDriver(ME), true)
})

test("release removes the claim only when it names this pid", () => {
  releaseDriver(ME + 1)
  assert.equal(readDriverLease()?.pid, ME)
  releaseDriver(ME)
  assert.equal(readDriverLease(), null)
  assert.equal(liveDriver(), null)
})

test("ensureDriver: off is off, a missing door is named, a live driver is reused", () => {
  const door = join(HOME, "driver")
  assert.deepEqual(ensureDriver(door, { AGENTIC_OS_DRIVER: "0" }), { ok: false, why: "the driver is off (AGENTIC_OS_DRIVER=0)" })
  const missing = ensureDriver(door, {})
  assert.equal(missing.ok, false)
  assert.match(missing.why, /no driver at .*driver/)
  assert.equal(claimDriver(ME), true)
  const live = ensureDriver(door, {})
  assert.equal(live.ok, true)
  assert.match(live.why, /already running/)
})
