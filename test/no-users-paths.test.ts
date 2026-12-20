import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { defaultJevRunner } from "../src/permissions.ts"

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) walk(path, out)
    else out.push(path)
  }
  return out
}

test("src and bin contain no /Users/ path literals", () => {
  const hits: string[] = []
  for (const root of ["src", "bin"]) {
    for (const file of walk(root)) {
      const lines = readFileSync(file, "utf8").split("\n")
      lines.forEach((line, i) => {
        if (line.includes("/Users/")) hits.push(`${file}:${i + 1}:${line.trim()}`)
      })
    }
  }
  assert.deepEqual(hits, [], `machine-local /Users/ path literal under src or bin:\n${hits.join("\n")}`)
})

test("defaultJevRunner resolves jev from HOME/.local/bin when JEV_BIN is unset", () => {
  const home = mkdtempSync(join(tmpdir(), "whl-home-bin-"))
  const binDir = join(home, ".local", "bin")
  mkdirSync(binDir, { recursive: true })
  const fakeJev = join(binDir, "jev")
  writeFileSync(
    fakeJev,
    `#!/usr/bin/env node\nconsole.log(JSON.stringify({ answers: { q: { type: "noul", noul: 0.92 } } }))\n`,
    "utf8",
  )
  chmodSync(fakeJev, 0o755)

  const prevHome = process.env.HOME
  const prevBin = process.env.JEV_BIN
  delete process.env.JEV_BIN
  process.env.HOME = home
  try {
    assert.equal(defaultJevRunner(JSON.stringify({ operation: "read", target_path: "/tmp/a" })), "allow")
  } finally {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevBin === undefined) delete process.env.JEV_BIN
    else process.env.JEV_BIN = prevBin
    rmSync(home, { recursive: true, force: true })
  }
})
