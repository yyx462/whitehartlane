// src/driver/driver.ts — the driver: the node's only hands, and the only
// writer of what is alive on it.
//
// A long-lived process by design. It outlives every job, so "kill it"
// never depends on the job's own program being alive — the leak: abort
// on a dead orchestrator closed nothing, and booked the fleet dead.
//
// Three jobs, three owners (the k8s split, in whl's words): the engine
// decides, the store records, the driver acts and reports. Each tick the
// driver asks the store what is wanted (node-work/), asks the node
// through its registration (node-config.ts — never a spelled command),
// and writes back only what the node said.
import { execFileSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import {
  NODE_WORK_RESULT_TTL_MS,
  failNodeWork,
  pendingNodeWork,
  settleNodeWork,
  sweepNodeWorkResults,
  type ClosePane,
  type NodeWork,
  type NodeWorkResult,
  type PaneOutcome,
} from "../adapters/node-work.ts"
import { DRIVER_HEARTBEAT_MS, claimDriver, releaseDriver, renewDriver } from "../adapters/driver-lease.ts"
import { killPane, loadJob, pidAlive, revivePane } from "../adapters/store.ts"
import { homeRoot } from "../core/home.ts"
import { jsonAt } from "../doors/runners.ts"
import { judgeAfter, targetFor, type NodeView } from "./close.ts"
import { loadNode, nodeArgv, type NodeRegistration } from "./node-config.ts"

// one call to the node: the program and its words in, a status and
// stdout out. A node that refused or crashed answers with a status —
// the caller decides what a refusal means; it is never "nothing there".
export type NodeRunner = (bin: string, args: string[]) => { status: number; stdout: string }

const runNode: NodeRunner = (bin, args) => {
  try {
    return { status: 0, stdout: execFileSync(bin, args, { encoding: "utf8", timeout: 30_000 }) }
  } catch (err) {
    const e = err as { status?: unknown; stdout?: unknown }
    return { status: typeof e.status === "number" ? e.status : 1, stdout: typeof e.stdout === "string" ? e.stdout : "" }
  }
}

export const DRIVER_TICK_MS = 250

export type DriverDeps = {
  pid?: number
  node?: NodeRegistration
  run?: NodeRunner
  log?: (line: string) => void
  now?: () => Date
  tickMs?: number
}

export type TickReport = { handled: number; stopped?: string }

// -- what the node said -------------------------------------------------------

// the node's own JSON answers, read tolerantly: anything that is not the
// shape is "not answered" (null), never an empty list — an empty list
// would read as "nothing is alive".
function agentsOf(out: string): { name: string; pane: string }[] | null {
  const herdr = jsonAt(out, (d) => (d as { result?: { agents?: unknown } })?.result?.agents ?? null)
  if (Array.isArray(herdr)) {
    return herdr.flatMap((a) => {
      const { name, pane_id } = (a ?? {}) as { name?: unknown; pane_id?: unknown }
      return typeof name === "string" && typeof pane_id === "string" && pane_id ? [{ name, pane: pane_id }] : []
    })
  }
  const hc = jsonAt(out, (d) => (d as { terminals?: unknown })?.terminals ?? null)
  if (Array.isArray(hc)) {
    return hc.flatMap((t) => {
      const { name, address, state } = (t ?? {}) as { name?: unknown; address?: unknown; state?: unknown }
      if (state !== undefined && state !== "live") return []
      return typeof name === "string" && name && typeof address === "string" && address
        ? [{ name, pane: address }]
        : []
    })
  }
  return null
}

function panesOf(out: string): string[] | null {
  const herdr = jsonAt(out, (d) => (d as { result?: { panes?: unknown } })?.result?.panes ?? null)
  if (Array.isArray(herdr)) {
    return herdr.flatMap((p) => {
      const id = (p as { pane_id?: unknown } | null)?.pane_id
      return typeof id === "string" && id ? [id] : []
    })
  }
  const hc = jsonAt(out, (d) => (d as { terminals?: unknown })?.terminals ?? null)
  if (Array.isArray(hc)) {
    return hc.flatMap((t) => {
      const { address, state } = (t ?? {}) as { address?: unknown; state?: unknown }
      if (state !== undefined && state !== "live") return []
      return typeof address === "string" && address ? [address] : []
    })
  }
  return null
}

function observe(run: NodeRunner, node: NodeRegistration): NodeView {
  const agentArgv = nodeArgv(node, "agent_list")
  const paneArgv = nodeArgv(node, "pane_list")
  const agents = run(node.bin, agentArgv)
  const sameCall = agentArgv.length === paneArgv.length && agentArgv.every((w, i) => w === paneArgv[i])
  const panes = sameCall ? agents : run(node.bin, paneArgv)
  return {
    agents: agents.status === 0 ? agentsOf(agents.stdout) : null,
    panes: panes.status === 0 ? panesOf(panes.stdout) : null,
  }
}

// -- one request --------------------------------------------------------------

// The driver books what it OBSERVED — a death only, and a pane back
// alive when the record had it dead — and only on a job no live program
// is writing (one writer per job; the lease's own law).
function book(work: NodeWork, panes: PaneOutcome[]): string {
  if (!work.job) return "nothing booked — the request names no Job"
  const job = loadJob(work.job.sid, work.job.jid)
  if (!job) return `nothing booked — no job record ${work.job.sid}/${work.job.jid}`
  if (job.pid !== undefined && pidAlive(job.pid)) {
    return `nothing booked — orchestrator pid ${job.pid} is alive (one writer per job)`
  }
  let deaths = 0
  let revived = 0
  for (const o of panes) {
    const known = job.panes.find((p) => p.label === o.label)
    if (!known) continue // a pane the record never booked: nothing to mark
    if ((o.state === "gone" || o.state === "reused") && known.died === undefined) {
      deaths += 1
      killPane(job, o.label, "driver", o.why)
    } else if (o.state === "alive" && known.died !== undefined) {
      // the record called it dead and the node still lists it: the node wins
      revived += 1
      revivePane(job, o.label, "driver", o.why)
    }
  }
  return `booked ${deaths} death(s) and ${revived} back alive on ${job.id}`
}

export function handleClose(work: NodeWork, ctx: { pid: number; node: NodeRegistration; run: NodeRunner; at: Date }): NodeWorkResult {
  const { pid, node, run, at } = ctx
  const before = observe(run, node)
  const plan = work.panes.map((pane: ClosePane) => ({ pane, target: targetFor(pane, before) }))
  const closing = plan.filter((p) => "close" in p.target)
  let after: NodeView | null = null
  if (closing.length > 0) {
    for (const { target } of closing) run(node.bin, nodeArgv(node, "pane_close", { pane: (target as { close: string }).close }))
    after = observe(run, node)
  }
  const panes: PaneOutcome[] = plan.map(({ pane, target }) => {
    if (!("close" in target)) return { label: pane.label, pane: pane.pane, ...target }
    const ids = [...new Set([target.close, pane.pane].filter((id): id is string => Boolean(id)))]
    return { label: pane.label, pane: target.close, closed: true, ...judgeAfter(pane.label, ids, after) }
  })
  return { id: work.id, at: at.toISOString(), driver: { pid }, panes, booking: book(work, panes), node: before }
}

// A look: the node is asked, and nothing is done to it. The answer is the
// node's own list — or nulls where it did not answer.
export function handleLook(work: NodeWork, ctx: { pid: number; node: NodeRegistration; run: NodeRunner; at: Date }): NodeWorkResult {
  return {
    id: work.id,
    at: ctx.at.toISOString(),
    driver: { pid: ctx.pid },
    panes: [],
    booking: "nothing booked — the node was only asked",
    node: observe(ctx.run, ctx.node),
  }
}

// -- the loop -----------------------------------------------------------------

export function createDriver(deps: DriverDeps = {}) {
  const pid = deps.pid ?? process.pid
  const node = deps.node ?? loadNode()
  const run = deps.run ?? runNode
  const now = deps.now ?? (() => new Date())
  const home = homeRoot()
  const tickMs = deps.tickMs ?? DRIVER_TICK_MS
  const log = deps.log ?? ((line: string) => {
    try {
      mkdirSync(home, { recursive: true })
      appendFileSync(join(home, "driver.log"), `${now().toISOString()} ${line}\n`)
    } catch {
      /* a driver with no log is still the driver */
    }
  })
  let lastBeat = 0
  let timer: ReturnType<typeof setInterval> | undefined

  // one pass: renew the claim, drain the queue, age old answers
  function tick(): TickReport {
    const at = now()
    // a driver whose home was deleted is an orphan: nothing it serves exists
    if (!existsSync(home)) return { handled: 0, stopped: `the home ${home} is gone` }
    if (at.getTime() - lastBeat >= DRIVER_HEARTBEAT_MS) {
      if (!renewDriver(pid, at)) return { handled: 0, stopped: "another driver holds this home" }
      lastBeat = at.getTime()
    }
    let handled = 0
    for (const work of pendingNodeWork()) {
      try {
        const ctx = { pid, node, run, at }
        if (work.op !== "close" && work.op !== "look") throw new Error(`unknown op "${String(work.op)}"`)
        const result = work.op === "look" ? handleLook(work, ctx) : handleClose(work, ctx)
        settleNodeWork(work.id, result)
        const said = result.panes.length > 0 ? result.panes.map((p) => `${p.label} ${p.state}`).join(", ") : "nothing to do"
        log(`request ${work.id} (${work.op}, ${work.panes.length} pane(s)) — ${said}; ${result.booking}`)
      } catch (err) {
        // a request that throws every tick must not spin forever: it gets
        // an answer that names the error
        const why = err instanceof Error ? err.message : String(err)
        failNodeWork(work.id, why, pid)
        log(`request ${work.id} NOT attempted — ${why}`)
      }
      handled += 1
    }
    sweepNodeWorkResults(NODE_WORK_RESULT_TTL_MS, at.getTime())
    return { handled }
  }

  const driver = {
    tick,
    // false = a live driver already holds this home (nothing started)
    start(): boolean {
      if (!claimDriver(pid, now())) return false
      log(`driver up — pid ${pid}, home ${home}, node ${node.bin} (${node.source})`)
      process.on("SIGTERM", () => driver.stop("SIGTERM"))
      process.on("SIGINT", () => driver.stop("SIGINT"))
      const first = tick()
      if (first.stopped) {
        driver.stop(first.stopped)
        return true
      }
      timer = setInterval(() => {
        const r = tick()
        if (r.stopped) driver.stop(r.stopped)
      }, tickMs)
      return true
    },
    stop(why: string): void {
      if (timer) clearInterval(timer)
      // the last line first: "no claim" is what every reader takes for "the driver is gone"
      log(`driver down — ${why}`)
      releaseDriver(pid)
      process.exit(0)
    },
  }
  return driver
}
