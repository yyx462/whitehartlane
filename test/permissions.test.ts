import assert from "node:assert/strict"
import test from "node:test"
import { homedir } from "node:os"
import { join } from "node:path"
import { evaluatePermission } from "../src/permissions.ts"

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
