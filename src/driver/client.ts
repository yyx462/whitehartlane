// src/driver/client.ts — what the door says to the driver: a request and
// a wait for the answer. Never a spelled node command — the door has no
// hands (the rule: the one who decides never touches the machine).
import { join } from "node:path"
import { enqueueNodeWork, readNodeWorkResult, type ClosePane, type NodeWorkResult } from "../adapters/node-work.ts"
import { ensureDriver } from "../adapters/driver-lease.ts"

// how long the door waits for an answer before it reports "not confirmed"
// and books the truth
export const CLOSE_WAIT_MS = 10_000

export type CloseReport = {
  // the driver's answer, or null when none arrived
  result: NodeWorkResult | null
  // one sentence on how the wait ended
  why: string
  // the panes the node did not confirm gone — what the record keeps alive
  survivors: ClosePane[]
}

// the driver's own entry file: the caller's sibling (dev: bin/driver;
// npm bundle: dist/driver), unless pointed elsewhere
export function driverDoor(root: string): string {
  return process.env.AGENTIC_OS_DRIVER_DOOR ?? join(root, "driver")
}

export async function closeThroughDriver(
  job: { sid: string; jid: string },
  panes: ClosePane[],
  opts: {
    door: string
    waitMs?: number
    env?: NodeJS.ProcessEnv
    sleep?: (ms: number) => Promise<void>
    now?: () => number
  },
): Promise<CloseReport> {
  const { door, waitMs = CLOSE_WAIT_MS, env = process.env, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now } = opts
  // with no word from the node, an OPEN pane is never assumed gone; a
  // pane the record already booked dead stays as it was
  const stillOpen = panes.filter((p) => p.open)
  const unanswered = (why: string): CloseReport => ({ result: null, why, survivors: stillOpen })
  if (panes.length === 0) return { result: null, why: "nothing to close", survivors: [] }
  if (env.AGENTIC_OS_DRIVER === "0") return unanswered("the driver is off (AGENTIC_OS_DRIVER=0)")

  // the request is written BEFORE the driver is started: one already
  // alive answers it, and one started here finds it waiting
  const work = enqueueNodeWork({ op: "close", by: "abort", job, panes })
  const started = ensureDriver(door, env)
  if (!started.ok) return unanswered(started.why)

  const deadline = now() + waitMs
  for (;;) {
    const result = readNodeWorkResult(work.id)
    if (result) {
      if (result.error) return { result, why: `the driver could not attempt it: ${result.error}`, survivors: stillOpen }
      // what the record keeps alive: a pane the node still lists, and an
      // open pane the node could not confirm
      const survivors = panes.flatMap((p) => {
        const state = result.panes.find((x) => x.label === p.label)?.state ?? "unknown"
        return state === "alive" || (state === "unknown" && p.open) ? [p] : []
      })
      return { result, why: "the driver answered", survivors }
    }
    if (now() >= deadline) return unanswered(`no answer in ${waitMs} ms (request ${work.id} stays queued)`)
    await sleep(100)
  }
}
