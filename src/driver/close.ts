// src/driver/close.ts — "close this pane" as one decision, with the
// node's own answers as its only inputs. No fs, no clock, no process:
// tests drive it with literals.
//
// The law (INV-4, the record must not lie): a pane is GONE only when the
// node stopped listing it. A node that could not be asked answers
// UNKNOWN — never a death. The receipt: a ledger that was down read as
// "no live panes", and abort booked the fleet dead.
import type { ClosePane } from "../adapters/node-work.ts"

// what the node said when asked. null = it could not be asked.
export type NodeView = {
  agents: { name: string; pane: string }[] | null
  panes: string[] | null
}

// WHICH pane is ours, before anything is closed: either the id to close,
// or an answer that needs no close at all.
export type CloseTarget = { close: string } | { state: "gone" | "reused" | "unknown"; why: string }

// The NAME is the identity — a pane id can be recycled. For a pane the
// record counts open, the booked id is the fallback for one whose agent
// left, and a booked id that now hosts ANOTHER agent is a stranger's
// pane: spared.
export function targetFor(pane: ClosePane, view: NodeView): CloseTarget {
  if (!view.agents) return { state: "unknown", why: "the node did not answer agent list" }
  const mine = view.agents.find((a) => a.name === pane.label)
  if (mine) return { close: mine.pane }
  // No agent of that name. A pane the record still counts open may be
  // ours with its agent gone — a bare shell — and is matched by its
  // booked id. One the record already booked dead is matched by NAME
  // only: its id may belong to someone else now.
  if (!pane.open || !pane.pane) return { state: "gone", why: "no agent of that name on the node" }
  if (!view.panes) return { state: "unknown", why: "the node did not answer pane list" }
  if (!view.panes.includes(pane.pane)) return { state: "gone", why: `pane ${pane.pane} is not on the node` }
  const stranger = view.agents.find((a) => a.pane === pane.pane)
  if (stranger) return { state: "reused", why: `pane ${pane.pane} now hosts "${stranger.name}" — spared` }
  // booked, listed, no agent in it: our pane with its agent gone — a bare shell
  return { close: pane.pane }
}

// AFTER the close — the same node, asked again. Still listed by name or
// by id = alive; no longer listed = gone; not answerable = unknown.
export function judgeAfter(
  label: string,
  ids: string[],
  after: NodeView | null,
): { state: "gone" | "alive" | "unknown"; why: string } {
  if (!after || !after.agents || !after.panes) return { state: "unknown", why: "the node did not answer after the close" }
  if (after.agents.some((a) => a.name === label)) return { state: "alive", why: "its agent is still on the node" }
  const listed = ids.find((id) => after.panes?.includes(id))
  if (listed !== undefined) return { state: "alive", why: `pane ${listed} is still listed` }
  return { state: "gone", why: "the node no longer lists it" }
}
