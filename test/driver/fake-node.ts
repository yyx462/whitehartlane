// test/driver/fake-node.ts — a scripted node, installed as the ONLY program
// on PATH. It answers like a multiplexer from a state file, closes what it
// is asked to close, and can be told to refuse one call or to keep one
// pane open. Every call it gets is logged, so a test can read exactly
// what the runtime asked of the node.
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

export type FakeNode = {
  bin: string
  state: string
  calls: string
  set: (agents: { name: string; pane_id: string }[], panes: string[], stubborn?: string[], refuse?: string[]) => void
  // forget every call logged so far
  reset: () => void
  callsMade: () => string[]
}

export function installFakeNode(prefix = "whl-fake-node-"): FakeNode {
  const bin = mkdtempSync(join(tmpdir(), prefix))
  const state = join(bin, "state.json")
  const calls = join(bin, "calls.log")
  writeFileSync(
    join(bin, "herdr"),
    `#!${process.execPath}
const fs = require("node:fs")
const args = process.argv.slice(2)
const state = JSON.parse(fs.readFileSync(process.env.FAKE_NODE_STATE, "utf8"))
fs.appendFileSync(process.env.FAKE_NODE_CALLS, JSON.stringify(args) + "\\n")
const key = args.join(" ")
if (state.refuse.includes(key)) { console.error("fake node: refused " + key); process.exit(1) }
if (key === "agent list") console.log(JSON.stringify({ id: "cli:agent:list", result: { agents: state.agents } }))
else if (key === "pane list") console.log(JSON.stringify({ id: "cli:pane:list", result: { panes: state.panes.map((pane_id) => ({ pane_id })) } }))
else if (key.startsWith("pane close ")) {
  const id = args[2]
  if (state.stubborn.includes(id)) { console.error("fake node: the pane refuses to close"); process.exit(1) }
  state.panes = state.panes.filter((p) => p !== id)
  state.agents = state.agents.filter((a) => a.pane_id !== id)
  fs.writeFileSync(process.env.FAKE_NODE_STATE, JSON.stringify(state))
  console.log("{}")
} else { console.error("fake node: unknown call " + key); process.exit(1) }
`,
  )
  chmodSync(join(bin, "herdr"), 0o755)
  return {
    bin,
    state,
    calls,
    set: (agents, panes, stubborn = [], refuse = []) =>
      writeFileSync(state, JSON.stringify({ agents, panes, stubborn, refuse })),
    reset: () => rmSync(calls, { force: true }),
    callsMade: () =>
      existsSync(calls)
        ? readFileSync(calls, "utf8").split("\n").filter(Boolean).map((line) => (JSON.parse(line) as string[]).join(" "))
        : [],
  }
}
