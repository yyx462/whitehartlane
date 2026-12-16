// src/driver/node-config.ts — the node registration.
//
// A node is anything that can open a pane and run an agent in it: a
// local multiplexer, a script, another machine behind ssh. The runtime
// spells a node's commands in ONE place — the registration — and reads
// them from there: `nodes.toml` under the home (the machine's own;
// AGENTIC_OS_NODES points elsewhere), else the built-in default, which
// is today's one node.
//
// The loader is typed and loud. A registration that lacks a command, or
// names one the runtime cannot use, refuses at LOAD — never mid-abort.
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { parse as parseToml } from "smol-toml"
import { homeRoot } from "../core/home.ts"

// every operation the driver asks of a node. A new one is declared here
// first; every registration must then carry it.
export const NODE_OPS = ["agent_list", "pane_list", "pane_close"] as const
export type NodeOp = (typeof NODE_OPS)[number]

export type NodeRegistration = {
  // how to reach the node: the program, then the words that come before
  // every call (a machine behind ssh: bin = "ssh", prefix = ["box", "herdr"])
  bin: string
  prefix: string[]
  // what to ask it — an argv template per operation; a {word} is filled per call
  ops: Record<NodeOp, string[]>
  // where the registration came from — the log names it
  source: string
}

// today's one node, spelled once: no registration file means today's behaviour
export const DEFAULT_NODE: Omit<NodeRegistration, "source"> = {
  bin: "herdr",
  prefix: [],
  ops: {
    agent_list: ["agent", "list"],
    pane_list: ["pane", "list"],
    pane_close: ["pane", "close", "{pane}"],
  },
}

// herdr-core (hc) node: used automatically when running inside Herdr.app
// (HC_TERMINAL_ID set) or AGENTIC_OS_RUNTIME=hc, unless nodes.toml overrides it.
export const HC_NODE: Omit<NodeRegistration, "source"> = {
  bin: "hc",
  prefix: [],
  ops: {
    agent_list: ["ls", "--json"],
    pane_list: ["ls", "--json"],
    pane_close: ["kill", "{pane}"],
  },
}

export function nodeConfigPath(): string {
  return process.env.AGENTIC_OS_NODES ?? join(homeRoot(), "nodes.toml")
}

const isWords = (v: unknown): v is string[] =>
  Array.isArray(v) && v.length > 0 && v.every((w) => typeof w === "string" && w.length > 0)

export function loadNode(path: string = nodeConfigPath(), env: NodeJS.ProcessEnv = process.env): NodeRegistration {
  if (!existsSync(path)) {
    const useHc =
      env.AGENTIC_OS_RUNTIME === "hc" ||
      (Boolean(env.HC_TERMINAL_ID) && env.AGENTIC_OS_RUNTIME !== "herdr")
    if (useHc) return { ...HC_NODE, ops: { ...HC_NODE.ops }, source: "built-in hc default" }
    return { ...DEFAULT_NODE, ops: { ...DEFAULT_NODE.ops }, source: "built-in default" }
  }
  const fail = (why: string): never => {
    throw new Error(`node registration ${path}: ${why}`)
  }
  let raw: unknown
  try {
    raw = parseToml(readFileSync(path, "utf8"))
  } catch (err) {
    return fail(`not valid TOML (${err instanceof Error ? err.message : String(err)})`)
  }
  const node = (raw as { node?: unknown } | null)?.node
  if (!node || typeof node !== "object") return fail("no [node] section")
  const { bin, prefix, ops } = node as { bin?: unknown; prefix?: unknown; ops?: unknown }
  if (typeof bin !== "string" || bin.length === 0) return fail("[node] bin must be a non-empty string — how to reach the node")
  if (prefix !== undefined && !isWords(prefix)) return fail("[node] prefix must be a list of non-empty strings")
  if (!ops || typeof ops !== "object") return fail(`no [node.ops] section — it must declare: ${NODE_OPS.join(", ")}`)
  for (const key of Object.keys(ops)) {
    if (!(NODE_OPS as readonly string[]).includes(key)) return fail(`unknown op "${key}" in [node.ops] — known: ${NODE_OPS.join(", ")}`)
  }
  const table = ops as Record<string, unknown>
  for (const op of NODE_OPS) {
    if (!isWords(table[op])) return fail(`[node.ops] ${op} must be a list of non-empty strings`)
  }
  const declared = table as Record<NodeOp, string[]>
  if (!declared.pane_close.some((w) => w.includes("{pane}"))) {
    return fail('[node.ops] pane_close must name the pane it closes — a "{pane}" word is missing')
  }
  // the driver fills exactly one word, in one op; a {word} anywhere else
  // would throw on every call — refused here, at load
  for (const op of NODE_OPS) {
    for (const word of declared[op]) {
      for (const filled of word.match(/\{\w+\}/g) ?? []) {
        if (op !== "pane_close" || filled !== "{pane}") {
          return fail(`[node.ops] ${op}: "${word}" — the runtime fills only {pane}, and only in pane_close`)
        }
      }
    }
  }
  return {
    bin,
    prefix: Array.isArray(prefix) ? [...(prefix as string[])] : [],
    ops: { ...declared },
    source: path,
  }
}

// the words the driver runs for one operation: the registration's
// template with its {words} filled. An unfilled {word} is a bug in the
// caller, so it refuses here rather than dialling a node with braces.
export function nodeArgv(node: NodeRegistration, op: NodeOp, fill: Record<string, string> = {}): string[] {
  return [...node.prefix, ...node.ops[op]].map((word) =>
    word.replace(/\{(\w+)\}/g, (_m, key: string) => {
      if (!(key in fill)) throw new Error(`node op ${op}: {${key}} is not filled`)
      return fill[key]
    }),
  )
}
