import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import test from "node:test"

const ROOT = resolve(import.meta.dirname, "..")
const SKILL_TEXT = readFileSync(join(ROOT, "skills", "yyx-whl", "SKILL.md"), "utf8")

test("whl --skill prints skills/yyx-whl/SKILL.md verbatim from dev checkout", () => {
  const r = spawnSync(process.execPath, ["--experimental-strip-types", join(ROOT, "bin", "whitehartlane"), "--skill"], {
    encoding: "utf8",
  })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout, SKILL_TEXT)
})

test("whl --help advertises whl --skill", () => {
  const r = spawnSync(process.execPath, ["--experimental-strip-types", join(ROOT, "bin", "whitehartlane"), "--help"], {
    encoding: "utf8",
  })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /whl --skill/)
})

test("bundled dist/whitehartlane.mjs --skill works standalone with no skills/ directory beside it", () => {
  const built = spawnSync(process.execPath, [join(ROOT, "build.mjs")], { cwd: ROOT, encoding: "utf8" })
  assert.equal(built.status, 0, built.stderr)

  const iso = mkdtempSync(join(tmpdir(), "whl-skill-iso-"))
  try {
    const standalone = join(iso, "whitehartlane.mjs")
    copyFileSync(join(ROOT, "dist", "whitehartlane.mjs"), standalone)
    const r = spawnSync(process.execPath, [standalone, "--skill"], { cwd: iso, encoding: "utf8" })
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.stdout, SKILL_TEXT)
  } finally {
    rmSync(iso, { recursive: true, force: true })
  }
})
