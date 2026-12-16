// verify-fix — the ship door's exit when no next round can judge a fix:
// every blocked finding's OWN repro (the review's kept bytes) is re-run
// on a detached checkout of the newer head. All pass → the door merges
// under its own drift guards, with a receipt and a ledger row that say
// the fix commits were not re-reviewed; anything else refuses.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { outcomeOf, verifiedFixComment, verifyFix } from "../src/doors/verify-fix.ts"

const ROOT = join(import.meta.dirname, "..")
const BIN = join(ROOT, "bin", "whitehartlane")

const HEAD = 'import assert from "node:assert/strict"\nimport test from "node:test"\n'
const WAITS = `${HEAD}import { wait } from "../../src/wait.ts"\ntest("waits", () => { assert.equal(wait(), true) })\n`

type Finding = { id: string; body?: string; kept?: boolean }
type Spec = {
  fixed?: boolean
  dirty?: boolean
  findings?: Finding[]
  verdict?: "reject" | "accept" | null
  noBase?: boolean
  deps?: "ok" | "broken"
  adopted?: Record<string, string>
}

// main → feat (the judged head J: wait() is false) → one fix commit F.
// The working tree sits on feat: the OPERATOR's checkout.
function world(spec: Spec = {}) {
  const tmp = mkdtempSync(join(tmpdir(), "aos-verify-fix-"))
  const home = join(tmp, "home")
  const repo = join(tmp, "repo")
  mkdirSync(join(repo, "src"), { recursive: true })
  const g = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
  g("init", "-q", "-b", "main", ".")
  g("config", "user.email", "t@t.local")
  g("config", "user.name", "t")
  if (spec.deps) {
    mkdirSync(join(repo, "dep"))
    writeFileSync(join(repo, "dep", "index.js"), "export const two = () => 2\n")
    writeFileSync(join(repo, "dep", "package.json"), JSON.stringify({ name: "tiny-dep", version: "1.0.0", main: "index.js" }))
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "fx", version: "1.0.0", dependencies: { "tiny-dep": "file:./dep" } }, null, 2))
    const pkg = { name: "fx", version: "1.0.0", dependencies: { "tiny-dep": "file:./dep" } }
    writeFileSync(
      join(repo, "package-lock.json"),
      JSON.stringify(
        spec.deps === "broken"
          ? { name: "fx", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "fx", version: "1.0.0" } } }
          : { name: "fx", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": pkg, dep: { name: "tiny-dep", version: "1.0.0" }, "node_modules/tiny-dep": { resolved: "dep", link: true } } },
        null,
        2,
      ),
    )
  }
  writeFileSync(join(repo, "src", "wait.ts"), "export const wait = () => true\n")
  g("add", "-A")
  g("commit", "-qm", "base")
  const base = g("rev-parse", "HEAD")
  g("checkout", "-qb", "feat")
  writeFileSync(join(repo, "src", "wait.ts"), "export const wait = () => false\n")
  g("add", "-A")
  g("commit", "-qm", "feat")
  const judged = g("rev-parse", "HEAD")
  // the fix commit: only the committed bytes may be verified (it always
  // moves the head, so "unfixed" is still a NEWER head than the verdict's)
  writeFileSync(join(repo, "src", "fix-note.ts"), "export const note = 'fix'\n")
  writeFileSync(join(repo, "src", "wait.ts"), `export const wait = () => ${spec.fixed ? "true" : "false"}\n`)
  for (const [path, body] of Object.entries(spec.adopted ?? {})) {
    mkdirSync(dirname(join(repo, path)), { recursive: true })
    writeFileSync(join(repo, path), body)
  }
  g("add", "-A")
  g("commit", "-qm", "fix")
  const head = g("rev-parse", "HEAD")
  if (spec.dirty) writeFileSync(join(repo, "src", "wait.ts"), "export const wait = () => false // uncommitted\n")

  const findings = spec.findings ?? []
  const review = join(home, "sessions", "s-r2", "jobs", "j1", "run", "data", "review")
  const verdictPath = join(review, "verdict.json")
  const verdict = {
    verdict: spec.verdict ?? "reject",
    ...(spec.noBase ? {} : { base }),
    head: judged,
    blocked: spec.verdict === "accept" ? [] : findings.map(({ id }) => ({ id, severity: "P1", claim: `claim ${id}`, repro: { test_path: `test/review/${id}.test.ts` } })),
  }
  if (spec.verdict !== null) {
    mkdirSync(review, { recursive: true })
    writeFileSync(verdictPath, JSON.stringify(verdict))
    for (const f of findings) {
      if (f.kept === false) continue
      const dest = join(review, "repros", "test", "review", `${f.id}.test.ts`)
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, f.body ?? WAITS)
    }
  }
  // the gh stub: the PR's head rides PR_HEAD; everything else is recorded
  const gh = join(tmp, "gh")
  writeFileSync(gh, ["#!/bin/sh", `case "$1 $2" in "pr view") echo "\${PR_HEAD:-}" ;;`, `  *) printf '%s\\n' "$*" >> ${JSON.stringify(join(tmp, "gh-calls.txt"))} ;;`, "esac", "exit 0", ""].join("\n"))
  chmodSync(gh, 0o755)

  const mergeFile = join(tmp, "merge-happened.txt")
  const ship = (over: { head?: string; base?: string; args?: string[]; env?: Record<string, string> } = {}) =>
    spawnSync(
      process.execPath,
      ["--experimental-strip-types", BIN, "ship", repo, "--pr", "42", "--head", over.head ?? "feat", "--base", over.base ?? "main", "--merge-cmd", `echo merged >> ${JSON.stringify(mergeFile)}`, ...(over.args ?? ["--verify-fix"])],
      {
        env: { ...process.env, AGENTIC_OS_HOME: home, AGENTIC_OS_NOTIFY: "0", WHL_GATE_LEDGER: join(tmp, "gate.jsonl"), PATH: `${tmp}:${process.env.PATH ?? ""}`, PR_HEAD: head, ...over.env },
        encoding: "utf8",
        timeout: 60_000,
      },
    )
  return {
    tmp,
    home,
    repo,
    g,
    base,
    judged,
    head,
    verdict,
    verdictPath,
    ship,
    merged: () => existsSync(mergeFile),
    calls: () => (existsSync(join(tmp, "gh-calls.txt")) ? readFileSync(join(tmp, "gh-calls.txt"), "utf8") : ""),
    rows: () => (existsSync(join(tmp, "gate.jsonl")) ? readFileSync(join(tmp, "gate.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []),
    worktrees: () => g("worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length,
    done: () => rmSync(tmp, { recursive: true, force: true }),
  }
}

const NOTHING_MERGED = (w: ReturnType<typeof world>) => {
  assert.equal(w.merged(), false, "nothing merged")
  assert.equal(w.rows().length, 0, "no ledger row — the ledger records what HAPPENED")
  assert.doesNotMatch(w.calls(), /pr comment|pr merge/, "the PR heard nothing")
}

test("whl ship --verify-fix: every repro passes → merges, receipt on the PR, ledger row", () => {
  const w = world({ fixed: true, dirty: true, findings: [{ id: "m-1" }, { id: "m-2" }] })
  try {
    const r = w.ship()
    assert.equal(r.status, 0, `stdout: ${r.stdout}\nstderr: ${r.stderr}`)
    assert.match(r.stdout, /merged — verified fix: 2 of 2 finding\(s\) resolved by their own repros \(the fix commits were not re-reviewed\), receipt on the PR, ledger row written/)
    assert.ok(w.merged(), "the merge ran")
    assert.match(w.calls(), /pr comment 42 --body \*\*ship-gate: MERGED — VERIFIED FIX — 2 of 2 finding\(s\) resolved by their own repros/)
    assert.match(w.calls(), /the fix commits were not re-reviewed/)
    assert.match(w.calls(), /m-1.*passes ×2/)
    assert.match(w.calls(), /m-2.*passes ×2/)
    const row = w.rows().at(-1)
    assert.equal(row.action, "verify-fix")
    assert.equal(row.headSha, w.head, "the row names the bytes that were verified")
    assert.match(row.note, /verified fix — 2 of 2 findings resolved by their own repros; the fix commits were not re-reviewed/)
    assert.equal(row.stop, undefined, "no overrule, so no stop-rule fact beside it")
    // never the operator's working tree: its uncommitted bytes would FAIL the repro
    assert.match(readFileSync(join(w.repo, "src", "wait.ts"), "utf8"), /uncommitted/)
    assert.equal(existsSync(join(w.repo, "test")), false, "no repro was dropped into the operator's checkout")
    assert.equal(w.worktrees(), 1, "the detached checkout is gone")
  } finally {
    w.done()
  }
})

test("one repro still fails on an assertion → refuses, names it, merges nothing", () => {
  const w = world({ fixed: true, findings: [{ id: "m-1" }, { id: "m-2", body: `${HEAD}import { wait } from "../../src/wait.ts"\ntest("m-2", () => { assert.equal(wait(), "fixed") })\n` }] })
  try {
    const r = w.ship()
    assert.equal(r.status, 2, `stdout: ${r.stdout}\nstderr: ${r.stderr}`)
    assert.match(r.stderr, /verified fix REFUSED on \w{12} — 1 of 2 finding\(s\) not resolved/)
    assert.match(r.stderr, /m-2 \(P1\): its repro test\/review\/m-2\.test\.ts still fails on an assertion/)
    assert.doesNotMatch(r.stderr, /m-1/, "a resolved finding is not named as unresolved")
    NOTHING_MERGED(w)
  } finally {
    w.done()
  }
})

test("a repro that cannot load → refuses", () => {
  const w = world({ findings: [{ id: "m-1", body: `${HEAD}import { gone } from "../../src/gone.ts"\ntest("loads", () => { console.log(gone) })\n` }] })
  try {
    const r = w.ship()
    assert.equal(r.status, 2, `stdout: ${r.stdout}\nstderr: ${r.stderr}`)
    assert.match(r.stderr, /m-1 \(P1\): its repro test\/review\/m-1\.test\.ts cannot load/)
    NOTHING_MERGED(w)
  } finally {
    w.done()
  }
})

test("a blocked finding whose repro was not kept → refuses (the author's file at that path is no substitute)", () => {
  const w = world({ fixed: true, findings: [{ id: "m-1", kept: false }], adopted: { "test/review/m-1.test.ts": `${HEAD}test("weakened", () => { assert.equal(1, 1) })\n` } })
  try {
    const r = w.ship()
    assert.equal(r.status, 2, `stdout: ${r.stdout}\nstderr: ${r.stderr}`)
    assert.match(r.stderr, /cannot be verified on \w{12} — no kept repro for m-1 \(test\/review\/m-1\.test\.ts\)/)
    NOTHING_MERGED(w)
  } finally {
    w.done()
  }
})

test("the review's own bytes run, never the author's file at the same path", () => {
  const w = world({ findings: [{ id: "m-1" }], adopted: { "test/review/m-1.test.ts": `${HEAD}test("weakened", () => { assert.equal(1, 1) })\n` } })
  try {
    const r = w.ship()
    assert.equal(r.status, 2, `stdout: ${r.stdout}\nstderr: ${r.stderr}`)
    assert.match(r.stderr, /m-1 \(P1\): its repro test\/review\/m-1\.test\.ts still fails on an assertion/)
    assert.match(readFileSync(join(w.repo, "test/review/m-1.test.ts"), "utf8"), /weakened/, "the operator's copy is untouched")
    NOTHING_MERGED(w)
  } finally {
    w.done()
  }
})

test("the head equals the judged head → the overrule door is the tool", () => {
  const w = world({ fixed: true, findings: [{ id: "m-1" }] })
  try {
    const r = w.ship({ head: w.judged })
    assert.equal(r.status, 2, `stdout: ${r.stdout}\nstderr: ${r.stderr}`)
    assert.match(r.stderr, /the last verdict judged this exact head/)
    assert.match(r.stderr, /the overrule door is the tool for a judged head: whl ship <repo> --pr <n> --overrule <file\.json>/)
    NOTHING_MERGED(w)
  } finally {
    w.done()
  }
})

test("no verdict → refuses as today", () => {
  const w = world({ fixed: true, verdict: null })
  try {
    const r = w.ship()
    assert.equal(r.status, 2, `stdout: ${r.stdout}\nstderr: ${r.stderr}`)
    assert.match(r.stderr, /no review verdict exists for head \w{12} or its lineage — nothing to verify; levy a review first/)
    NOTHING_MERGED(w)
  } finally {
    w.done()
  }
})

test("the latest verdict is an accept → nothing to verify, the ordinary path", () => {
  const w = world({ fixed: true, verdict: "accept" })
  try {
    const r = w.ship()
    assert.equal(r.status, 2, `stdout: ${r.stdout}\nstderr: ${r.stderr}`)
    assert.match(r.stderr, /is 'accept' at \w{12} — nothing to verify; an accept is the ordinary path/)
    NOTHING_MERGED(w)
  } finally {
    w.done()
  }
})

test("the verdict a verify answers to is the NEAREST judged head, not the newest row", () => {
  const w = world({ verdict: null })
  try {
    // J (judged, wait() false) → J2 (wait() true) → H; a-1 is still
    // broken at H, b-1 is fixed — and a-1's row is the NEWER one
    const commit = (path: string, body: string) => {
      mkdirSync(dirname(join(w.repo, path)), { recursive: true })
      writeFileSync(join(w.repo, path), body)
      w.g("add", "-A")
      w.g("commit", "-qm", path)
      return w.g("rev-parse", "HEAD")
    }
    const j2 = commit("src/wait.ts", "export const wait = () => true\n")
    const h = commit("src/other.ts", "export const other = 1\n")
    const NEVER = `${HEAD}import { wait } from "../../src/wait.ts"\ntest("a-1", () => { assert.equal(wait(), "never") })\n`
    const now = Date.now() / 1000
    for (const [sid, head, id, body, at] of [["s-a", w.judged, "a-1", NEVER, now], ["s-b", j2, "b-1", WAITS, now - 5000]] as const) {
      const dir = join(w.home, "sessions", sid, "jobs", "j1", "run", "data", "review")
      mkdirSync(join(dir, "repros", "test", "review"), { recursive: true })
      // a real verdict names its base (prove.sh writes base: BASE_SHA) —
      // nameless, the door's own drift guard refuses before this law shows
      writeFileSync(join(dir, "verdict.json"), JSON.stringify({ verdict: "reject", base: w.base, head, blocked: [{ id, severity: "P1", claim: `claim ${id}`, repro: { test_path: `test/review/${id}.test.ts` } }] }))
      writeFileSync(join(dir, "repros", "test", "review", `${id}.test.ts`), body)
      utimesSync(join(dir, "verdict.json"), at, at)
    }
    const r = w.ship({ env: { PR_HEAD: h } })
    assert.equal(r.status, 0, `stdout: ${r.stdout}\nstderr: ${r.stderr}`)
    assert.match(w.calls(), /b-1.*passes ×2/)
    assert.doesNotMatch(w.calls(), /a-1/)
    assert.equal(w.rows().at(-1).headSha, h)
  } finally {
    w.done()
  }
})

test("the drift guards still refuse: a moved PR head, a moved base, a nameless base, a sha for a base", () => {
  const cases: Array<[string, (w: ReturnType<typeof world>) => unknown, RegExp, Partial<Spec>]> = [
    ["PR head", (w) => w.ship({ env: { PR_HEAD: w.judged } }), /the PR is at \w{12} but the repros passed on \w{12} — bytes nothing verified would ride the merge/, {}],
    ["base", (w) => { w.g("checkout", "-q", "main"); writeFileSync(join(w.repo, "src", "trunk.ts"), "export const trunk = 1\n"); w.g("add", "-A"); w.g("commit", "-qm", "trunk moved"); w.g("checkout", "-q", "feat"); return w.ship() }, /base main moved/, {}],
    ["nameless base", (w) => w.ship(), /the verdict does not name the base it judged/, { noBase: true }],
    ["sha base", (w) => w.ship({ base: w.base }), /is a sha — the base's drift cannot be verified/, {}],
  ]
  for (const [name, run, why, spec] of cases) {
    const w = world({ fixed: true, findings: [{ id: "m-1" }], ...spec })
    try {
      const r = run(w) as ReturnType<typeof w.ship>
      assert.notEqual(r.status, 0, `${name}: the door must refuse (stdout: ${r.stdout}\nstderr: ${r.stderr})`)
      assert.match(r.stderr, why, name)
      NOTHING_MERGED(w)
    } finally {
      w.done()
    }
  }
})

test("the checkout's deps are installed: a repro needing node_modules passes — a degraded install refuses as cannot-load", () => {
  const NEEDS_DEP = `${HEAD}import { two } from "tiny-dep"\ntest("dep", () => { assert.equal(two(), 2) })\n`
  for (const deps of ["ok", "broken"] as const) {
    const w = world({ deps, findings: [{ id: "m-1", body: NEEDS_DEP }] })
    try {
      const r = w.ship()
      if (deps === "ok") {
        assert.equal(r.status, 0, `stdout: ${r.stdout}\nstderr: ${r.stderr}`)
        assert.ok(w.merged(), "the repro loaded its dep: npm ci ran in the verify checkout")
      } else {
        assert.equal(r.status, 2, `stdout: ${r.stdout}\nstderr: ${r.stderr}`)
        assert.match(r.stderr, /deps install degraded/)
        assert.match(r.stderr, /m-1 \(P1\): its repro test\/review\/m-1\.test\.ts cannot load/)
        NOTHING_MERGED(w)
      }
    } finally {
      w.done()
    }
  }
})

test("a degraded install is named on EVERY refusal it may have caused — a dep reached from inside a test body refuses as a crash, not 'cannot load'", () => {
  // measured: with a dep-free test passing first in the same file, the
  // missing dep's error no longer classifies load-error (prove.sh's
  // isLoadError requires that NO test passed) — the repro's own output
  // then reads as a broken fix; only the install's exit status knows
  const NEEDS_DEP_LATE = `${HEAD}import { createRequire } from "node:module"\ntest("no deps", () => { assert.equal(1, 1) })\ntest("needs deps", () => { assert.equal(createRequire(import.meta.url)("tiny-dep").two(), 2) })\n`
  const w = world({ deps: "broken", findings: [{ id: "m-1", body: NEEDS_DEP_LATE }] })
  try {
    const r = w.ship()
    assert.equal(r.status, 2, `stdout: ${r.stdout}\nstderr: ${r.stderr}`)
    assert.match(r.stderr, /m-1 \(P1\): its repro test\/review\/m-1\.test\.ts crashes on a non-assertion error/)
    assert.match(r.stderr, /deps install degraded/, "the refusal names the install — the repro's own output cannot")
    NOTHING_MERGED(w)
  } finally {
    w.done()
  }
})

test("the grammar: --help states the limit; one door per run; --pr stays a number", () => {
  const w = world({ fixed: true, findings: [{ id: "m-1" }] })
  try {
    const help = w.ship({ args: ["--help"] })
    assert.equal(help.status, 0, help.stderr)
    assert.match(help.stdout, /--verify-fix: a head NEWER than the last reject/)
    assert.match(help.stdout, /the fix commits are not re-reviewed/)
    const both = w.ship({ args: ["--verify-fix", "--overrule", "/dev/null"] })
    assert.equal(both.status, 2)
    assert.match(both.stderr, /--overrule and --verify-fix are two doors — pass one/)
    const neither = w.ship({ args: [] })
    assert.equal(neither.status, 2)
    assert.match(neither.stderr, /usage: whitehartlane ship <repo> --pr <n> \(--overrule <file\.json> \| --verify-fix\)/)
    const inject = spawnSync(process.execPath, ["--experimental-strip-types", BIN, "ship", w.repo, "--pr", "77; echo injected", "--verify-fix"], { encoding: "utf8", cwd: w.tmp, env: { ...process.env, AGENTIC_OS_HOME: w.home }, timeout: 60_000 })
    assert.equal(inject.status, 2)
    assert.match(inject.stderr, /--pr wants a number/)
    NOTHING_MERGED(w)
  } finally {
    w.done()
  }
})

test("verifyFix: a crash, a flaky repro and a killed run each refuse; the checkout leaves no trace", () => {
  const flag = join(mkdtempSync(join(tmpdir(), "aos-verify-flag-")), "flag")
  const FLAKY = `${HEAD}import { existsSync, writeFileSync } from "node:fs"\nimport { flag } from "../../src/flag.ts"\ntest("flaky", () => { if (existsSync(flag)) return; writeFileSync(flag, "1"); assert.fail("first run fails") })\n`
  const cases: Array<[string, string, RegExp, number?]> = [
    ["crash", `${HEAD}test("crashes", () => { null.x })\n`, /crashes on a non-assertion error/],
    ["flaky", FLAKY, /is flaky \(runs disagree\): fail-assert then pass/],
    ["killed", `${HEAD}test("hangs", () => { for (;;) {} })\n`, /was killed \(timeout\/signal\)/, 700],
  ]
  for (const [name, body, why, runMs] of cases) {
    const w = world({ findings: [{ id: "m-1", body }], adopted: { "src/flag.ts": `export const flag = ${JSON.stringify(flag)}\n` } })
    const before = readdirSync(tmpdir()).filter((n) => n.startsWith("whl-verify-fix-")).length
    try {
      const v = verifyFix({ repo: w.repo, headSha: w.head, verdict: w.verdict, verdictPath: w.verdictPath, ...(runMs ? { runMs } : {}) })
      assert.equal(v.ok, false, `${name}: ${JSON.stringify(v)}`)
      assert.match(v.ok ? "" : v.why, new RegExp(`m-1 \\(P1\\): its repro test/review/m-1\\.test\\.ts ${why.source}`), name)
      assert.equal(w.worktrees(), 1, `${name}: the detached checkout is removed`)
      assert.equal(readdirSync(tmpdir()).filter((n) => n.startsWith("whl-verify-fix-")).length, before, `${name}: no scratch left`)
    } finally {
      w.done()
    }
  }
})

test("outcomeOf is prove.sh's own classification, pinned to its source", () => {
  const run = (code: number | null, out: string, extra: Partial<Parameters<typeof outcomeOf>[0]> = {}) => outcomeOf({ code, signal: null, capped: false, out, ...extra })
  assert.equal(run(0, "✔ ok"), "pass")
  assert.equal(run(1, "AssertionError: 1 !== 2"), "fail-assert")
  assert.equal(run(1, "Error [ERR_MODULE_NOT_FOUND]: Cannot find module"), "load-error")
  assert.equal(run(1, "TypeError: boom"), "runtime-error")
  assert.equal(run(124, ""), "killed")
  assert.equal(run(null, "", { signal: "SIGTERM" }), "killed")
  assert.equal(run(null, "", { capped: true }), "killed")
  const prove = readFileSync(join(ROOT, "templates", "pr-review", "hooks", "prove.sh"), "utf8")
  for (const line of [
    /killed: e\.signal != null \|\| e\.status == null \|\| e\.status === 124/,
    /if \(r\.code === 0\) return "pass"/,
    /if \(\/AssertionError\/\.test\(r\.err\)\) return "fail-assert"/,
    /const isLoadError = \(out\) => !\/\^✔\/m\.test\(out\) && \/ERR_MODULE_NOT_FOUND\|Cannot find \(module\|package\)\|SyntaxError\|ERR_UNSUPPORTED\/\.test\(out\)/,
    /return "runtime-error"/,
  ]) {
    assert.match(prove, line, "prove.sh's distinctions changed — verify-fix's twin must move with them")
  }
})

test("the receipt states the limit and names every resolved finding", () => {
  const verdict = { verdict: "reject", head: "a".repeat(40), blocked: [{ id: "m-1", severity: "P1", claim: "claim m-1" }, { id: "m-2", severity: "P0", claim: "claim m-2" }] }
  const c = verifiedFixComment({ pr: "42", verdict, headSha: "b".repeat(40), by: "opencode:ses_x", passes: [{ id: "m-1", test_path: "test/review/m-1.test.ts" }, { id: "m-2", test_path: "test/review/m-2.test.ts" }] })
  assert.match(c, /VERIFIED FIX — 2 of 2 finding\(s\) resolved by their own repros\*\* \*\(by opencode:ses_x\)\*/)
  assert.match(c, /Verified fix — 2 of 2 findings resolved by their own repros; the fix commits were not re-reviewed\./)
  assert.match(c, /No lens read the commits after aaaaaaaaaaaa/)
  assert.match(c, /\*\*m-1\*\* \(P1\): claim m-1 — repro `test\/review\/m-1\.test\.ts` passes ×2/)
  assert.match(c, /\*\*m-2\*\* \(P0\): claim m-2/)
  assert.match(c, /a verified fix, not a review\./)
})
