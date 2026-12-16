// node-config — the registration is the ONE place a node's commands are
// spelled, and it refuses at load, never mid-abort.
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

const HOME = mkdtempSync(join(tmpdir(), "whl-node-config-"))
process.env.AGENTIC_OS_HOME = HOME
process.env.AGENTIC_OS_NODES = join(HOME, "nodes.toml")
const { DEFAULT_NODE, HC_NODE, loadNode, nodeArgv, nodeConfigPath } = await import("../../src/driver/node-config.ts")

test.after(() => rmSync(HOME, { recursive: true, force: true }))

const GOOD = `
[node]
bin = "ssh"
prefix = ["box", "herdr"]

[node.ops]
agent_list = ["agent", "list"]
pane_list  = ["pane", "list"]
pane_close = ["pane", "close", "{pane}"]
`

test("no registration file is today's node: the built-in default answers", () => {
  const node = loadNode(nodeConfigPath(), {})
  assert.equal(node.bin, DEFAULT_NODE.bin)
  assert.deepEqual(node.ops, DEFAULT_NODE.ops)
  assert.deepEqual(node.prefix, [])
  assert.equal(node.source, "built-in default")
  // a registration nobody edited never hands out the default object itself
  node.ops.pane_close.push("x")
  assert.deepEqual(loadNode(nodeConfigPath(), {}).ops, DEFAULT_NODE.ops)
})

test("no registration file inside Herdr.app (HC_TERMINAL_ID or AGENTIC_OS_RUNTIME=hc) selects HC_NODE", () => {
  const missing = join(HOME, "no-such-nodes.toml")
  const byTerm = loadNode(missing, { HC_TERMINAL_ID: "t2q" })
  assert.equal(byTerm.bin, HC_NODE.bin)
  assert.deepEqual(byTerm.ops, HC_NODE.ops)
  assert.equal(byTerm.source, "built-in hc default")

  const byEnv = loadNode(missing, { AGENTIC_OS_RUNTIME: "hc" })
  assert.equal(byEnv.bin, "hc")

  const overrideHerdr = loadNode(missing, { HC_TERMINAL_ID: "t2q", AGENTIC_OS_RUNTIME: "herdr" })
  assert.equal(overrideHerdr.bin, DEFAULT_NODE.bin)
})

test("the registration says how to reach the node, and the prefix rides every call", () => {
  writeFileSync(nodeConfigPath(), GOOD)
  const node = loadNode()
  assert.equal(node.bin, "ssh")
  assert.equal(node.source, nodeConfigPath())
  assert.deepEqual(nodeArgv(node, "pane_close", { pane: "wK:p1" }), ["box", "herdr", "pane", "close", "wK:p1"])
  assert.deepEqual(nodeArgv(node, "agent_list"), ["box", "herdr", "agent", "list"])
})

test("AGENTIC_OS_NODES points the registration somewhere else", () => {
  const elsewhere = join(HOME, "elsewhere.toml")
  writeFileSync(elsewhere, GOOD)
  writeFileSync(nodeConfigPath(), "not = 1")
  process.env.AGENTIC_OS_NODES = elsewhere
  try {
    assert.equal(loadNode().source, elsewhere)
  } finally {
    process.env.AGENTIC_OS_NODES = join(HOME, "nodes.toml")
  }
})

const BAD: [string, string, RegExp][] = [
  ["not TOML", "[node\nbin = 1", /not valid TOML/],
  ["no node section", "[other]\nbin = \"x\"\n", /no \[node\] section/],
  ["bin not a string", "[node]\nprefix = []\n", /bin must be a non-empty string/],
  ["no ops", "[node]\nbin = \"x\"\n", /no \[node\.ops\] section/],
  ["an unknown op", GOOD.replace('pane_list  = ["pane", "list"]', 'pane_kill = ["pane", "kill"]'), /unknown op "pane_kill"/],
  ["a missing op", GOOD.replace('pane_list  = ["pane", "list"]', ""), /pane_list must be a list/],
  ["a close that names no pane", GOOD.replace('"{pane}"', '"--all"'), /\{pane\}.*is missing/],
  ["an empty word list", GOOD.replace('pane_list  = ["pane", "list"]', "pane_list  = []"), /pane_list must be a list/],
  ["a word the runtime cannot fill", GOOD.replace('agent_list = ["agent", "list"]', 'agent_list = ["agent", "list", "{who}"]'), /fills only \{pane\}/],
  ["a second word inside the close", GOOD.replace('"{pane}"', '"{pane}-{force}"'), /fills only \{pane\}/],
]

for (const [name, text, want] of BAD) {
  test(`a bad registration refuses at load: ${name}`, () => {
    writeFileSync(nodeConfigPath(), text)
    assert.throws(() => loadNode(), (err: Error) => {
      assert.match(err.message, /node registration .*: /)
      assert.match(err.message, want)
      return true
    })
  })
}

test("an unfilled {word} refuses before the node is dialled", () => {
  const node = loadNode(join(HOME, "missing.toml"))
  assert.throws(() => nodeArgv(node, "pane_close"), /\{pane\} is not filled/)
})
