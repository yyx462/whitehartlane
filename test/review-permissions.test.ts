// keeper-0002: every path a review job's brief or config.sh names must
// exist when the lenses run and be covered by that job's opencode.json
// external_directory allowlist — so a lens reviewer reads the tree under
// review on its first try instead of tripping deny-unneeded, and never
// has to guess a scratch path under ~/.scratch/.
import assert from "node:assert/strict"
import { execFileSync, execSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import test from "node:test"
import { Rail } from "../src/adapters/rail.ts"
import { teardownReviewLabs } from "../src/adapters/teardown.ts"
import { allowGlobs, decidePermission, declareScope, under } from "../src/core/permission.ts"
import { loadManifest } from "../src/doors/hooks.ts"
import { prepareReview } from "../src/doors/review.ts"
import { prepareRun } from "../src/doors/run.ts"
import { programRootsOf } from "../src/engines/engine.ts"
import { fakeHerdr } from "./util.ts"

const ROOT = join(import.meta.dirname, "..")

// Plant a synthetic home under os.tmpdir() so tests leave zero droppings
// outside temp space while keeping REPO/STAGED_DIR inside `home` (where
// permission.ts's temp-outside-home exemption does NOT mask missing roots).
const HOME = realpathSync(mkdtempSync(join(tmpdir(), "whl-k0002-home-")))
process.env.AGENTIC_OS_HOME = join(HOME, ".local", "share", "agentic-os")
process.env.AGENTIC_OS_NOTIFY = "0"
test.after(() => rmSync(HOME, { recursive: true, force: true }))

function makeRepo(where: string): string {
  mkdirSync(join(where, "src"), { recursive: true })
  const g = (...args: string[]) =>
    execFileSync("git", ["-C", where, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
  g("init", "-q", "-b", "main")
  g("config", "user.email", "t@t.local")
  g("config", "user.name", "t")
  writeFileSync(join(where, "src", "wait.ts"), "export const wait = () => true\n")
  writeFileSync(join(where, "README.md"), "# demo\n")
  g("add", "-A")
  g("commit", "-q", "-m", "base")
  g("checkout", "-q", "-b", "feat")
  writeFileSync(join(where, "src", "wait.ts"), "export const wait = () => false\n")
  g("add", "-A")
  g("commit", "-q", "-m", "feat")
  return where
}

// Parse single-quoted VAR='...' entries written by shellQuote() in config.sh.
function readConfigVars(cfgPath: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of readFileSync(cfgPath, "utf8").split("\n")) {
    const m = line.match(/^([A-Z_]+)='((?:[^']|'\\'')*)'$/)
    if (m) out[m[1]!] = m[2]!.replace(/'\\''/g, "'")
  }
  return out
}

// Match a target path against an opencode.json external_directory map,
// EXCLUDING generic TEMP_ROOTS so paths planted inside os.tmpdir() only
// count as covered when explicitly granted by the job's own roots.
const TEMP_KEYS = new Set(Object.keys(allowGlobs([])))
function coveredByJobAllowlist(ext: Record<string, string>, target: string): boolean {
  const candidates = new Set([target])
  try {
    candidates.add(realpathSync(target))
  } catch {
    // target may be a not-yet-created scratch subdir under an allowed dir
  }
  for (const [glob, action] of Object.entries(ext)) {
    if (action !== "allow" || TEMP_KEYS.has(glob)) continue
    const base = glob.endsWith("/**") ? glob.slice(0, -3) : glob
    for (const c of candidates) {
      if (glob.endsWith("/**") ? under(c, base) : c === base) return true
    }
  }
  return false
}

// Extract every `../../...` path named in a lens brief (substituting the
// lens's unit id for `<your-id>` and stripping trailing punctuation).
function briefPaths(brief: string, unitId: string): string[] {
  const found = new Set<string>()
  for (const m of brief.matchAll(/\.\.\/\.\.\/[^\s),:;"'`]+/g)) {
    let raw = m[0].replaceAll("<your-id>", unitId).replace(/[.,;:]+$/, "")
    // skip illustrative placeholder paths like .../principles-<n>.test.ts
    if (raw.includes("<")) continue
    found.add(raw)
  }
  return [...found]
}

test("review job: every path named by config.sh and the lens brief exists and is covered by opencode.json", () => {
  const repo = makeRepo(join(HOME, "scratch", "repo"))
  const stagedDir = join(HOME, "scratch", "staged-prog")
  const traceDir = join(HOME, "scratch", "trace")
  mkdirSync(join(traceDir, "units", "alice"), { recursive: true })
  writeFileSync(join(traceDir, "units", "alice", "result.md"), "done\n")

  // 1. Materialize through the real review door
  const ready = prepareReview(
    { repo, base: "main", head: "feat", out: stagedDir, traceDir, model: "acme/flash" },
    join(ROOT, "templates"),
  )
  assert.ok(ready.ok && !ready.skipped, `prepareReview failed: ${JSON.stringify(ready)}`)

  // 2. Book & stage through the real run door
  const booked = prepareRun(ready.dir)
  assert.ok(booked.ok && "job" in booked, `prepareRun failed: ${JSON.stringify(booked)}`)
  const runDir = booked.job.dir

  try {
    // 3. Construct the real Rail the exact way bin/orchestrator does
    const programRoots = programRootsOf(runDir)
    const rail = new Rail({
      argvDir: runDir,
      workflow: "fan-out",
      programRoots,
      home: HOME,
      ledger: null,
      log: () => {},
      shepRunner: () => ({ status: 0, stdout: "" }),
      herdrRunner: fakeHerdr().runner,
    })
    // fanOutEngine pre-seeds the run root before running stages
    rail.writePermissions(rail.taskDir)

    // 4. Run the real intake gate (materializes data/review/head, base, orders, diff, pr.md)
    execSync("bash hooks/intake.sh", { cwd: runDir, encoding: "utf8" })

    const runOc = JSON.parse(readFileSync(join(runDir, "opencode.json"), "utf8")) as {
      permission: { external_directory: Record<string, string> }
    }
    const runExt = runOc.permission.external_directory

    // 5. Every path named in config.sh (REPO, STAGED_DIR) exists and is
    // explicitly covered by the job's opencode.json allowlist (and read-only)
    const cfg = readConfigVars(join(runDir, "data", "review", "config.sh"))
    assert.ok(cfg.REPO && cfg.STAGED_DIR, `config.sh missing REPO or STAGED_DIR: ${JSON.stringify(cfg)}`)
    for (const [key, p] of [
      ["REPO", cfg.REPO],
      ["STAGED_DIR", cfg.STAGED_DIR],
    ] as const) {
      assert.ok(existsSync(p), `config.sh ${key}=${p} must exist`)
      assert.ok(
        coveredByJobAllowlist(runExt, p),
        `run opencode.json external_directory must explicitly cover config.sh ${key} (${p})`,
      )
      assert.equal(runExt[p], "allow", `run opencode.json must grant bare ${key} (${p})`)
      assert.equal(runExt[`${p}/**`], "allow", `run opencode.json must grant ${key}/** (${p}/**)`)
    }

    // 6. For every lens unit: pre-seed unit opencode.json (the way spawnWorker
    // does), check every brief path exists + is covered, and verify scratch
    // guidance + ro write refusal.
    const manifest = loadManifest(runDir)
    const lensesStage = manifest.stages?.find((s) => s.id === "lenses")
    assert.ok(lensesStage && lensesStage.units && lensesStage.units.length > 0, "lenses stage must declare units")

    for (const u of lensesStage.units) {
      const unitDir = join(runDir, "units", u.id)
      mkdirSync(unitDir, { recursive: true })
      const brief = [lensesStage.preamble ?? "", u.brief].filter(Boolean).join("\n\n")
      writeFileSync(join(unitDir, "brief.md"), brief)
      rail.writePermissions(unitDir)

      const unitOc = JSON.parse(readFileSync(join(unitDir, "opencode.json"), "utf8")) as {
        permission: { external_directory: Record<string, string> }
      }
      const unitExt = unitOc.permission.external_directory

      // config.sh paths covered in the lens sandbox too
      for (const [key, p] of [
        ["REPO", cfg.REPO],
        ["STAGED_DIR", cfg.STAGED_DIR],
      ] as const) {
        assert.ok(
          coveredByJobAllowlist(unitExt, p),
          `unit ${u.id} opencode.json must cover config.sh ${key} (${p})`,
        )
        // ro enforcement: a write ask into REPO or STAGED_DIR is refused flat
        const writeAsk = decidePermission({
          question: `Permission required\nthe agent wants to write ${join(p, "touched.txt")}`,
          scope: rail.scope,
          home: HOME,
          cwd: unitDir,
        })
        assert.equal(writeAsk.decision, "deny", `writes into ${key} must stay refused (ro root)`)
        assert.equal(writeAsk.escalatable, false, `ro denial on ${key} must not escalate`)
        assert.match(writeAsk.message, /read-only root/)
      }

      // Every path named in the lens brief resolves to an existing entry and is covered
      const paths = briefPaths(brief, u.id)
      assert.ok(paths.length >= 6, `expected lens ${u.id} brief to name review paths, got: ${paths.join(", ")}`)
      for (const rel of paths) {
        const abs = resolve(unitDir, rel)
        assert.ok(existsSync(abs), `lens ${u.id} brief path ${rel} -> ${abs} must exist after intake`)
        assert.ok(
          coveredByJobAllowlist(unitExt, abs),
          `lens ${u.id} opencode.json must cover brief path ${rel} (${abs})`,
        )
        assert.ok(
          coveredByJobAllowlist(runExt, abs),
          `run opencode.json must cover brief path ${rel} (${abs})`,
        )
      }

      // Brief names the run's own hooks/ + allowed scratch paths so lenses never guess ~/.scratch/
      assert.match(brief, /\.\.\/\.\.\/hooks\//, `lens ${u.id} brief should name ../../hooks/`)
      assert.match(brief, /\.\/scratch\//, `lens ${u.id} brief should name ./scratch/ as allowed scratch`)
      assert.match(brief, /\$TMPDIR/, `lens ${u.id} brief should name $TMPDIR as allowed scratch`)
      assert.match(brief, /~\/\.scratch\//, `lens ${u.id} brief should warn against ~/.scratch/`)
      assert.ok(
        coveredByJobAllowlist(unitExt, join(unitDir, "scratch", "basecheck")),
        `lens ${u.id} opencode.json must cover ./scratch/`,
      )
    }

    // Also verify every ../../ path named in REVIEWER.md exists and is covered
    const reviewerMd = readFileSync(join(runDir, "data", "REVIEWER.md"), "utf8")
    const sampleUnit = join(runDir, "units", lensesStage.units[0]!.id)
    for (const rel of briefPaths(reviewerMd, lensesStage.units[0]!.id)) {
      const abs = resolve(sampleUnit, rel)
      assert.ok(existsSync(abs), `REVIEWER.md path ${rel} -> ${abs} must exist after intake`)
      assert.ok(coveredByJobAllowlist(runExt, abs), `run opencode.json must cover REVIEWER.md path ${rel} (${abs})`)
    }
  } finally {
    teardownReviewLabs(runDir)
  }
})

test("programRootsOf preserves ro markers on transit to Rail without re-warning", (t) => {
  const dir = mkdtempSync(join(HOME, "prog-roots-"))
  writeFileSync(
    join(dir, "roots.txt"),
    ["ro /opt/review-repo", "/opt/rw-root", "ro /Users/x/.ssh/id_rsa", ""].join("\n"),
  )
  const warn = t.mock.method(console, "error", () => {})
  const roots = programRootsOf(dir)
  assert.deepEqual(roots, ["ro /opt/review-repo", "/opt/rw-root"])
  assert.equal(warn.mock.calls.length, 1, "hard-deny ro root still warns loudly once")

  const scope = declareScope(["/opt/task-dir", ...roots])
  assert.equal(warn.mock.calls.length, 1, "idempotent transit warns zero extra times")
  assert.deepEqual(scope.roots, ["/opt/task-dir", "/opt/review-repo", "/opt/rw-root"])
  assert.deepEqual(scope.ro, ["/opt/review-repo"])

  const globs = allowGlobs(scope.roots)
  assert.equal(globs["/opt/review-repo"], "allow")
  assert.equal(globs["/opt/review-repo/**"], "allow")
  assert.equal(globs["ro /opt/review-repo"], undefined, "ro marker must never leak into opencode.json keys")

  const v = decidePermission({
    question: "Permission required\nthe agent wants to write /opt/review-repo/src/a.ts",
    scope,
  })
  assert.equal(v.decision, "deny")
  assert.equal(v.escalatable, false)
  assert.match(v.message, /read-only root/)
})
