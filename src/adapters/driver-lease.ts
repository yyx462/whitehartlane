// src/adapters/driver-lease.ts — the driver's own claim: one driver per
// home, and it outlives every job.
//
// "Is a driver running?" is answered from a file, never from a process
// name: <home>/driver.json names the pid and when it last beat. The
// shape is the job lease's (store.ts) — a written, time-limited claim —
// applied to the component that must keep answering when a job's own
// program is dead.
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { writeFileAtomic } from "../core/atomic-file.ts"
import { homeRoot } from "../core/home.ts"
import { pidAlive } from "./store.ts"

export type DriverLease = { pid: number; started: string; renewed: string }

// the driver beats every HEARTBEAT. A claim older than STALE means its
// process is gone or wedged, and a new one may take the home.
export const DRIVER_HEARTBEAT_MS = 2_000
export const DRIVER_STALE_MS = 15_000

export function driverLeasePath(): string {
  return join(homeRoot(), "driver.json")
}

export function readDriverLease(): DriverLease | null {
  const path = driverLeasePath()
  if (!existsSync(path)) return null
  try {
    const lease = JSON.parse(readFileSync(path, "utf8")) as DriverLease
    return typeof lease.pid === "number" ? lease : null
  } catch {
    return null
  }
}

export function driverStale(lease: DriverLease, now = Date.now()): boolean {
  return now - Date.parse(lease.renewed) > DRIVER_STALE_MS
}

// THE one answer to "is a driver live on this home?"
export function liveDriver(now = Date.now()): DriverLease | null {
  const lease = readDriverLease()
  if (!lease || driverStale(lease, now)) return null
  return pidAlive(lease.pid) ? lease : null
}

function createLease(lease: DriverLease): boolean {
  try {
    mkdirSync(homeRoot(), { recursive: true })
    // wx: the claim is won by creating the file, so two starters racing
    // cannot both believe they hold the home
    writeFileSync(driverLeasePath(), `${JSON.stringify(lease)}\n`, { flag: "wx" })
    return true
  } catch {
    return false
  }
}

export function claimDriver(pid: number, now = new Date()): boolean {
  const lease: DriverLease = { pid, started: now.toISOString(), renewed: now.toISOString() }
  if (createLease(lease)) return true
  if (liveDriver(now.getTime())) return false
  // a dead driver's claim is not a driver: take it over
  rmSync(driverLeasePath(), { force: true })
  return createLease(lease)
}

// false = the file no longer names this pid — someone took the home, stop
export function renewDriver(pid: number, now = new Date()): boolean {
  const lease = readDriverLease()
  if (!lease || lease.pid !== pid) return false
  writeFileAtomic(driverLeasePath(), `${JSON.stringify({ ...lease, renewed: now.toISOString() }, null, 2)}\n`)
  return true
}

export function releaseDriver(pid: number): void {
  const lease = readDriverLease()
  if (lease?.pid === pid) rmSync(driverLeasePath(), { force: true })
}

// start one if none is live. `door` is the driver's own entry file, the
// caller's sibling (dev: bin/driver; npm bundle: dist/driver).
// AGENTIC_OS_DRIVER=0 opts out — the test lane sets it, so no test ever
// leaves a driver behind.
export function ensureDriver(door: string, env: NodeJS.ProcessEnv = process.env): { ok: boolean; why: string } {
  if (env.AGENTIC_OS_DRIVER === "0") return { ok: false, why: "the driver is off (AGENTIC_OS_DRIVER=0)" }
  const live = liveDriver()
  if (live) return { ok: true, why: `the driver is already running (pid ${live.pid})` }
  if (!existsSync(door)) return { ok: false, why: `no driver at ${door}` }
  let child
  try {
    child = spawn(process.execPath, ["--experimental-strip-types", door], {
      detached: true,
      stdio: "ignore",
      env: { ...env, AGENTIC_OS_DRIVER: "1" },
    })
  } catch (err) {
    return { ok: false, why: `could not start the driver (${err instanceof Error ? err.message : String(err)})` }
  }
  // a spawn that fails reports through this event; unhandled it would
  // take the caller down with it — the caller hears a missing answer
  child.on("error", () => {})
  child.unref()
  return { ok: true, why: `the driver was started (pid ${child.pid})` }
}
