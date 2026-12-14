// src/driver/client.ts — what the door says to the driver: a request and
// a wait for the answer. Never a spelled node command — the door has no
// hands (the rule: the one who decides never touches the machine).
import { join } from "node:path"
import { enqueueNodeWork, readNodeWorkResult, type ClosePane, type NodeSnapshot, type NodeWork, type NodeWorkResult } from "../adapters/node-work.ts"
import { ensureDriver } from "../adapters/driver-lease.ts"

// how long the door waits for an answer before it stops waiting
export const DRIVER_WAIT_MS = 10_000

export type DriverOpts = {
  door: string
  waitMs?: number
  // who is asking — the request and the driver's log name the caller
  by?: string
  env?: NodeJS.ProcessEnv
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

// the driver's own entry file: the caller's sibling (dev: bin/driver;
// npm bundle: dist/driver), unless pointed elsewhere
export function driverDoor(root: string): string {
  return process.env.AGENTIC_OS_DRIVER_DOOR ?? join(root, "driver")
}

// one request, one wait. `result` is null when no answer arrived, and
// `why` says how the wait ended.
async function askDriver(work: Omit<NodeWork, "id" | "at">, opts: DriverOpts): Promise<{ result: NodeWorkResult | null; why: string }> {
  const { door, waitMs = DRIVER_WAIT_MS, env = process.env, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now } = opts
  if (env.AGENTIC_OS_DRIVER === "0") return { result: null, why: "the driver is off (AGENTIC_OS_DRIVER=0)" }

  // the request is written BEFORE the driver is started: one already
  // alive answers it, and one started here finds it waiting
  const { id } = enqueueNodeWork(work)
  const started = ensureDriver(door, env)
  if (!started.ok) return { result: null, why: started.why }

  const deadline = now() + waitMs
  for (;;) {
    const result = readNodeWorkResult(id)
    if (result) return { result, why: result.error ? `the driver could not attempt it: ${result.error}` : "the driver answered" }
    if (now() >= deadline) return { result: null, why: `no answer in ${waitMs} ms (request ${id} stays queued)` }
    await sleep(100)
  }
}

export type CloseReport = {
  // the driver's answer, or null when none arrived
  result: NodeWorkResult | null
  // one sentence on how the wait ended
  why: string
  // the panes the node did not confirm gone — what the record keeps alive
  survivors: ClosePane[]
}

// Ask the driver to close panes. `job` is the record that receives what
// the node said; absent for a pane no Job claims.
export async function closeThroughDriver(
  job: { sid: string; jid: string } | undefined,
  panes: ClosePane[],
  opts: DriverOpts,
): Promise<CloseReport> {
  // with no word from the node, an OPEN pane is never assumed gone; a
  // pane the record already booked dead stays as it was
  const stillOpen = panes.filter((p) => p.open)
  const unanswered = (why: string): CloseReport => ({ result: null, why, survivors: stillOpen })
  if (panes.length === 0) return { result: null, why: "nothing to close", survivors: [] }

  const { result, why } = await askDriver({ op: "close", by: opts.by ?? "close", job, panes }, opts)
  if (!result || result.error) return unanswered(why)
  // what the record keeps alive: a pane the node still lists, and an
  // open pane the node could not confirm
  const survivors = panes.flatMap((p) => {
    const state = result.panes.find((x) => x.label === p.label)?.state ?? "unknown"
    return state === "alive" || (state === "unknown" && p.open) ? [p] : []
  })
  return { result, why, survivors }
}

export type LookReport = {
  // the node's own list, or null when the door got no answer at all
  node: NodeSnapshot | null
  why: string
}

// Ask the driver what is on the node. Nothing is touched.
export async function lookThroughDriver(opts: DriverOpts): Promise<LookReport> {
  const { result, why } = await askDriver({ op: "look", by: opts.by ?? "look", panes: [] }, opts)
  if (!result || result.error || !result.node) return { node: null, why }
  return { node: result.node, why }
}
