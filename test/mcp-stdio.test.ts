import assert from "node:assert/strict"
import { appendFileSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..")

test("whl mcp exposes all 12 tools cleanly over real stdio transport", async () => {
  const whlHome = mkdtempSync(join(tmpdir(), "whl-mcp-stdio-"))
  const teamsDir = resolve(rootDir, "teams")
  const transport = new StdioClientTransport({
    command: "node",
    args: ["--experimental-strip-types", resolve(rootDir, "bin", "whl.ts"), "mcp"],
    env: { ...process.env, WHL_HOME: whlHome, WHL_TEAMS_DIR: teamsDir } as Record<string, string>,
    stderr: "pipe",
  })
  const client = new Client({ name: "stdio-test", version: "1.0.0" })

  try {
    await client.connect(transport)
    const { tools } = await client.listTools()
    const names = tools.map((t) => t.name).sort()
    assert.deepEqual(names, [
      "knowledge_publish",
      "knowledge_search",
      "pr_review",
      "session_consult",
      "spur_run",
      "team_abort",
      "team_ask",
      "team_expose",
      "team_list",
      "team_poll",
      "worktree_diff",
      "worktree_reap",
    ])
    const props = (name: string) => (tools.find((t) => t.name === name)!.inputSchema as unknown as {
      properties: Record<string, { enum?: string[]; description?: string }>
    }).properties
    for (const name of ["team_ask", "spur_run", "pr_review"]) {
      assert.deepEqual(props(name).level.enum, ["thinking", "simple"], `${name}.level is an enum an agent can read`)
      assert.match(props(name).model.description ?? "", /REFUSED: whl never takes a model id/, `${name}.model says it is refused`)
    }
    assert.ok(props("knowledge_publish").unlinked, "knowledge_publish.unlinked is in the schema an agent can read")
    assert.match(props("knowledge_publish").job_id.description ?? "", /REFUSED/, "knowledge_publish.job_id says a missing lineage is refused")
    const res = await client.callTool({ name: "team_list", arguments: {} })
    const parsed = JSON.parse((res.content as Array<{ text?: string }>)[0]?.text ?? "{}")
    assert.equal(parsed.teams.length, 3)
  } finally {
    await client.close().catch(() => {})
    await transport.close().catch(() => {})
    rmSync(whlHome, { recursive: true, force: true })
  }
})

test("a server that outlived its own entry file stamps results as stale; an mtime-only touch does not (r-591852b3)", async () => {
  const whlHome = mkdtempSync(join(tmpdir(), "whl-mcp-stale-"))
  const entry = join(whlHome, "entry.mjs")
  writeFileSync(entry, `await import(${JSON.stringify(pathToFileURL(resolve(rootDir, "bin", "whl.ts")).href)})\n`)
  const transport = new StdioClientTransport({
    command: "node",
    args: ["--experimental-strip-types", entry, "mcp"],
    env: { ...process.env, WHL_HOME: whlHome, WHL_TEAMS_DIR: resolve(rootDir, "teams") } as Record<string, string>,
    stderr: "pipe",
  })
  const client = new Client({ name: "stale-test", version: "1.0.0" })
  const call = async (name: string, args: Record<string, unknown>) =>
    JSON.parse(((await client.callTool({ name, arguments: args })).content as Array<{ text?: string }>)[0]?.text ?? "{}")

  try {
    await client.connect(transport)
    assert.equal((await call("team_list", {})).stale, undefined)

    const touched = new Date(Date.now() + 3_600_000)
    utimesSync(entry, touched, touched)
    assert.equal((await call("team_list", {})).stale, undefined)

    appendFileSync(entry, "// rebuilt\n")
    const listed = await call("team_list", {})
    assert.ok(Array.isArray(listed.teams))
    assert.equal(typeof listed.stale, "string")
    assert.ok(listed.stale.includes(entry))
    assert.ok(listed.stale.includes("restart the whl MCP server"))
    assert.ok((await call("team_poll", { msg_id: "m-missing" })).stale)
  } finally {
    await client.close().catch(() => {})
    await transport.close().catch(() => {})
    rmSync(whlHome, { recursive: true, force: true })
  }
})
