// src/adapters/node-work.ts — the node work queue: what the runtime asks
// the driver to do, and what the driver answered.
//
// A request is one small file under the home; an answer is a result file
// beside it. Files, not a socket: a request written while no driver was
// alive is still there when one starts, and `ls` on the queue shows what
// is waiting — the same shape as levy-panes/.
//
// The door writes requests and reads answers. Only the driver settles
// them, and only from what the node said.
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs"
import { join } from "node:path"
import { writeFileAtomic } from "../core/atomic-file.ts"
import { homeRoot } from "../core/home.ts"
import { shortId } from "./store.ts"

// `open` = the record still counts this pane alive. Only such a pane may
// be closed by its booked id alone; one the record booked dead is matched
// by name only (its id may have been given to someone else since).
export type ClosePane = { label: string; pane?: string; open?: boolean }

export type NodeWork = {
  id: string
  // close = act on the listed panes; look = only ask the node what is there
  op: "close" | "look"
  at: string
  // who asked — the log and the result name the caller
  by: string
  // the Job whose record receives what the node said; absent for a look,
  // and for a pane no Job claims
  job?: { sid: string; jid: string }
  panes: ClosePane[]
}

// what the node said when it was asked. null = it could not be asked.
export type NodeSnapshot = {
  agents: { name: string; pane: string }[] | null
  panes: string[] | null
}

// what the node said about one pane. Four answers, and no default:
//   gone    = the node no longer lists it (observed — so it may be booked dead)
//   reused  = its pane id now hosts another agent: ours is gone, that one is spared
//   alive   = the node still lists it after the close
//   unknown = the node could not be asked. NOT a death.
export type PaneState = "gone" | "reused" | "alive" | "unknown"
export type PaneOutcome = { label: string; pane?: string; state: PaneState; why: string; closed?: boolean }

export type NodeWorkResult = {
  id: string
  at: string
  driver: { pid: number }
  panes: PaneOutcome[]
  // one sentence on what was written to the job record, or why nothing was
  booking: string
  // the node's own list — set by a look, and by any request that asked
  node?: NodeSnapshot
  // set when the driver could not attempt the request at all
  error?: string
}

// an answer nobody reads ages out, so the queue directory stays bounded
export const NODE_WORK_RESULT_TTL_MS = 10 * 60_000

export function nodeWorkRoot(): string {
  return join(homeRoot(), "node-work")
}

export function nodeWorkResultPath(id: string): string {
  return join(nodeWorkRoot(), `${id}.result.json`)
}

export function enqueueNodeWork(work: Omit<NodeWork, "id" | "at">): NodeWork {
  const full: NodeWork = { ...work, id: shortId("nw"), at: new Date().toISOString() }
  writeFileAtomic(join(nodeWorkRoot(), `${full.id}.json`), `${JSON.stringify(full, null, 2)}\n`)
  return full
}

const isRequest = (f: string) => f.endsWith(".json") && !f.endsWith(".result.json")

// every request waiting in the queue, oldest first
export function pendingNodeWork(): NodeWork[] {
  const root = nodeWorkRoot()
  if (!existsSync(root)) return []
  const out: NodeWork[] = []
  for (const f of readdirSync(root).filter(isRequest)) {
    const path = join(root, f)
    try {
      const w = JSON.parse(readFileSync(path, "utf8")) as NodeWork
      if (typeof w.id !== "string" || !Array.isArray(w.panes)) throw new Error("not a node work request")
      out.push(w)
    } catch (err) {
      // a request that cannot be read is set aside for a person to see —
      // never re-read on every tick, never deleted
      try {
        renameSync(path, join(root, `${f}.unreadable`))
      } catch {
        /* another driver took it first */
      }
      void err
    }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at))
}

export function readNodeWorkResult(id: string): NodeWorkResult | null {
  const path = nodeWorkResultPath(id)
  if (!existsSync(path)) return null
  try {
    return JSON.parse(readFileSync(path, "utf8")) as NodeWorkResult
  } catch {
    return null // half-written by a driver without the atomic write — ask again
  }
}

function settle(id: string, result: NodeWorkResult): void {
  // the answer first, the request gone second: a driver that dies between
  // the two leaves a request that is handled again — a close is idempotent
  writeFileAtomic(nodeWorkResultPath(id), `${JSON.stringify(result, null, 2)}\n`)
  rmSync(join(nodeWorkRoot(), `${id}.json`), { force: true })
}

export function settleNodeWork(id: string, result: Omit<NodeWorkResult, "id">): NodeWorkResult {
  const full = { ...result, id }
  settle(id, full)
  return full
}

// the driver could not attempt the request (a broken registration, a
// thrown template): the caller gets an answer, not a wait that never ends
export function failNodeWork(id: string, error: string, pid: number): void {
  settle(id, { id, at: new Date().toISOString(), driver: { pid }, panes: [], booking: "nothing booked — the request was not attempted", error })
}

export function sweepNodeWorkResults(maxAgeMs: number, now = Date.now()): number {
  const root = nodeWorkRoot()
  if (!existsSync(root)) return 0
  let swept = 0
  for (const f of readdirSync(root)) {
    if (!f.endsWith(".result.json") && !f.endsWith(".tmp")) continue
    const path = join(root, f)
    try {
      if (now - statSync(path).mtimeMs > maxAgeMs) {
        rmSync(path, { force: true })
        swept += 1
      }
    } catch {
      /* swept by another, or already gone */
    }
  }
  return swept
}
