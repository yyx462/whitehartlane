import assert from "node:assert/strict"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { defaultJevRunner, evaluatePermission, parseJevNoulOutput, pickAcpOptionId } from "../src/permissions.ts"

test("permissions enforce secrets, readonly mode, roots, and fail-closed jev", () => {
  const cwd = join(homedir(), "projects", "demo")

  const ssh = evaluatePermission({
    targetPath: "~/.ssh/id_rsa",
    operation: "read",
    cwd,
    allowedRoots: [],
    mode: "worktree",
    brief: "test",
  })
  assert.equal(ssh.decision, "deny")
  assert.equal(ssh.reason, "hard-deny-secret")

  const roWrite = evaluatePermission({
    targetPath: join(cwd, "src", "a.ts"),
    operation: "write",
    cwd,
    allowedRoots: [],
    mode: "readonly",
    brief: "review",
  })
  assert.equal(roWrite.decision, "deny")
  assert.equal(roWrite.reason, "readonly-mode")

  const declaredRoot = evaluatePermission({
    targetPath: "~/.vista/shots/1.png",
    operation: "read",
    cwd,
    allowedRoots: ["~/.vista"],
    mode: "readonly",
    brief: "inspect ui",
  })
  assert.equal(declaredRoot.decision, "allow")
  assert.equal(declaredRoot.reason, "inside-root")

  const grayAllow = evaluatePermission({
    targetPath: join(homedir(), "notes", "spec.md"),
    operation: "read",
    cwd,
    allowedRoots: [],
    mode: "readonly",
    brief: "read spec",
    jevRunner: () => "allow",
  })
  assert.equal(grayAllow.decision, "allow")
  assert.equal(grayAllow.reason, "jev-allow")

  const grayClosed = evaluatePermission({
    targetPath: join(homedir(), "notes", "spec.md"),
    operation: "read",
    cwd,
    allowedRoots: [],
    mode: "readonly",
    brief: "read spec",
    jevRunner: () => null,
  })
  assert.equal(grayClosed.decision, "deny")
  assert.equal(grayClosed.reason, "jev-deny-or-unavailable")
})

test("parseJevNoulOutput and defaultJevRunner speak jev noul --json contract", () => {
  assert.equal(parseJevNoulOutput(JSON.stringify({ answers: { q: { type: "noul", noul: 0.85 } } }), 0.6), "allow")
  assert.equal(parseJevNoulOutput(JSON.stringify({ answers: { q: { type: "noul", noul: 0.42 } } }), 0.6), "deny")
  assert.equal(parseJevNoulOutput("noul: 0.91", 0.6), "allow")
  assert.equal(parseJevNoulOutput("not-json", 0.6), null)

  const dir = mkdtempSync(join(tmpdir(), "whl-jev-"))
  const argsFile = join(dir, "args.json")
  const fakeJev = join(dir, "fake-jev.mjs")
  writeFileSync(
    fakeJev,
    `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs"\nwriteFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)))\nconsole.log(JSON.stringify({ answers: { q: { type: "noul", noul: 0.92 } } }))\n`,
    "utf8",
  )
  chmodSync(fakeJev, 0o755)

  const prevBin = process.env.JEV_BIN
  const prevGate = process.env.WHL_JEV_GATE
  process.env.JEV_BIN = fakeJev
  process.env.WHL_JEV_GATE = "whl-perm"
  try {
    const verdict = defaultJevRunner(JSON.stringify({ operation: "read", target_path: "/tmp/a" }))
    assert.equal(verdict, "allow")
    const recorded = JSON.parse(readFileSync(argsFile, "utf8")) as string[]
    assert.equal(recorded[0], "noul")
    assert.ok(recorded.includes("-s"))
    assert.ok(recorded.includes("--json"))
    assert.ok(recorded.includes("--record"))
    assert.ok(recorded.includes("whl-perm"))
  } finally {
    if (prevBin === undefined) delete process.env.JEV_BIN
    else process.env.JEV_BIN = prevBin
    if (prevGate === undefined) delete process.env.WHL_JEV_GATE
    else process.env.WHL_JEV_GATE = prevGate
    rmSync(dir, { recursive: true, force: true })
  }
})

test("pickAcpOptionId fails closed on deny when no reject option exists", () => {
  const allowOnly = [{ optionId: "allow_once", kind: "allow_once" }]
  assert.equal(pickAcpOptionId(allowOnly, "deny"), null)
  assert.equal(pickAcpOptionId(allowOnly, "allow"), "allow_once")
})
