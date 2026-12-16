// round-cap-banner — the round cap's banner (the owner's ruling: two
// rounds are the hard boundary). merge.sh's reject arm prints it when
// the round that just rejected was the LAST ALLOWED one: the next levy
// will be refused, and the two exits are the overrule door or the owner.
// Two halves, pinned the way test/stop-rule.test.ts pins its banner:
//   the READER on a canned program dir (no agents): armed → printed,
//   after the fixer's exit and beside the stop-rule banner; unarmed or
//   an older program → silence, never a crash
//   the WRITER: the real door (prepareReview) arms the banner exactly
//   when the levy it materializes is the last allowed round — and the
//   round it announces is the round the door then refuses at
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import test from "node:test"
import { prepareReview } from "../../src/doors/review.ts"

// a spare store for anything in this process that reads one before a
// fixture points AGENTIC_OS_HOME at its own
const SPARE_HOME = mkdtempSync(join(tmpdir(), "aos-cap-home-"))
process.env.AGENTIC_OS_HOME = SPARE_HOME
process.env.AGENTIC_OS_NOTIFY = "0"
test.after(() => rmSync(SPARE_HOME, { recursive: true, force: true }))

const ROOT = join(import.meta.dirname, "..", "..")
const TEMPLATES = join(ROOT, "templates")
const sq = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`
const BANNER =
  "merge: round 2 of max 2 — the round cap is reached: the NEXT whl review levy on this branch will be refused. two legal exits — (1) the overrule door, AT THE LAST JUDGED HEAD: whl ship /r --pr 42 --overrule <file.json>, every blocked finding answered with a one-line why (it merges exactly the bytes that verdict judged); (2) ask the owner, who may grant one more round (--extra-round, on record). A fix pushed after the cap cannot be re-reviewed yet: its head has no verdict to overrule, and this door refuses its levy"

test("the reader: merge.sh's reject arm prints the armed banner; unarmed or older programs stay silent", () => {
  const tmp = mkdtempSync(join(tmpdir(), "aos-cap-banner-"))
  try {
    const prog = join(tmp, "prog")
    mkdirSync(join(prog, "hooks"), { recursive: true })
    mkdirSync(join(prog, "data", "review"), { recursive: true })
    writeFileSync(join(prog, "hooks", "merge.sh"), readFileSync(join(TEMPLATES, "pr-review", "hooks", "merge.sh"), "utf8"))
    writeFileSync(join(prog, "hooks", "stop-rule.mjs"), readFileSync(join(TEMPLATES, "pr-review", "hooks", "stop-rule.mjs"), "utf8"))
    const base = [
      `REPO='${tmp}'`, `BASE_BRANCH='main'`, `BASE_SHA='${"a".repeat(40)}'`,
      `HEAD_BRANCH='feat'`, `HEAD_SHA='${"b".repeat(40)}'`, `TITLE='t'`, `AUTHOR=''`,
      `MERGE_CMD=''`, `PR_NUM=''`,
    ]
    const cfg = `STOP_CFG=${sq('{"rounds":2,"novelMax":1,"minRounds":2,"maxRounds":2}')}`
    const run = (extra: string[], blocked: unknown[]) => {
      writeFileSync(join(prog, "data", "review", "verdict.json"), JSON.stringify({ verdict: "reject", blocked }))
      writeFileSync(join(prog, "data", "review", "config.sh"), [...base, ...extra, ""].join("\n"))
      return spawnSync("bash", [join(prog, "hooks", "merge.sh")], { cwd: tmp, encoding: "utf8" })
    }
    const finding = [{ id: "n-1", severity: "P1", location: { file: "c.ts", line_start: 1 } }]
    // armed: printed, AFTER the fixer's exit (the exits read in order)
    const armed = run([`STOP_HISTORY='[]'`, cfg, `STOP_CAP_BANNER=${sq(BANNER)}`], finding)
    assert.notEqual(armed.status, 0, "a reject still fails the chain honestly")
    assert.ok(armed.stderr.includes(BANNER), `the last allowed round says so (stderr: ${armed.stderr.slice(-400)})`)
    assert.match(armed.stderr, /merge: the fixer's exit — fix \+ adopt the repros, or \(after round 1\) overrule/)
    assert.ok(armed.stderr.indexOf("the fixer's exit") < armed.stderr.indexOf(BANNER), "the fixer's exit reads first, the cap closes it")
    // the stop-rule banner STAYS, and both speak together
    const eligible = run([`STOP_HISTORY=${sq(JSON.stringify([{ buckets: ["run.ts:0"], p0: false }, { buckets: [], p0: false }]))}`, cfg, `STOP_CAP_BANNER=${sq(BANNER)}`], [])
    assert.match(eligible.stderr, /diminishing returns/)
    assert.ok(eligible.stderr.includes(BANNER))
    // unarmed (a round under the cap): silence on the cap
    const unarmed = run([`STOP_HISTORY='[]'`, cfg, `STOP_CAP_BANNER=''`], finding)
    assert.notEqual(unarmed.status, 0)
    assert.ok(!/round cap/.test(unarmed.stderr))
    // an older program: no such variable at all — no banner, no crash
    const older = run([`STOP_HISTORY='[]'`, cfg], finding)
    assert.notEqual(older.status, 0)
    assert.ok(!/round cap/.test(older.stderr))
    assert.doesNotMatch(older.stderr, /unbound variable/, `set -u must not trip on the absent variable: ${older.stderr.slice(-200)}`)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

// the writer: the real door, materializing into a fixture store. Each
// fixture gets its OWN store and its own bytes: fixtures built from
// identical bytes in the same second share commit shas, and a shared
// store then leaks one fixture's rounds onto another's lineage.
function fixtureRepo(where: string, trunkToml: string | null, commits = 2) {
  const repo = join(where, "repo")
  const tag = basename(where) // unique bytes → unique shas
  mkdirSync(repo, { recursive: true })
  const g = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
  g("init", "-q", "-b", "main", ".")
  g("config", "user.email", "t@t.local")
  g("config", "user.name", "t")
  if (trunkToml !== null) writeFileSync(join(repo, "review-gate.toml"), trunkToml)
  writeFileSync(join(repo, "a.ts"), `export const a = 0 // ${tag}\n`)
  g("add", "-A")
  g("commit", "-qm", "base")
  const baseSha = g("rev-parse", "main")
  g("checkout", "-qb", "feat")
  const heads: string[] = []
  for (let i = 1; i <= commits; i++) {
    writeFileSync(join(repo, "a.ts"), `export const a = ${i} // ${tag}\n`)
    g("add", "-A")
    g("commit", "-qm", `round ${i}`)
    heads.push(g("rev-parse", "HEAD"))
  }
  return { repo, baseSha, heads, home: join(where, "home") }
}
function round(x: ReturnType<typeof fixtureRepo>, sid: string, head: string, verdict: "reject" | "accept", ago: number) {
  const dir = join(x.home, "sessions", sid, "jobs", "j1", "run", "data", "review")
  mkdirSync(dir, { recursive: true })
  const file = join(dir, "verdict.json")
  writeFileSync(file, JSON.stringify({ verdict, repo: x.repo, base: x.baseSha, head, blocked: verdict === "reject" ? [{ id: `${sid}-1`, severity: "P1" }] : [] }))
  utimesSync(file, Date.now() / 1000 - ago, Date.now() / 1000 - ago)
}

test("the writer: the door arms the banner exactly when this levy is the last allowed round — and the door then refuses at that round", () => {
  const tmp = mkdtempSync(join(tmpdir(), "aos-cap-arm-"))
  try {
    let n = 0
    // materialize only: prepareReview books nothing; it reads the store
    // through AGENTIC_OS_HOME, so point that at THIS fixture's store
    const materialize = (x: ReturnType<typeof fixtureRepo>, head: string) => {
      process.env.AGENTIC_OS_HOME = x.home
      const ready = prepareReview({ repo: x.repo, base: "main", head, model: "acme/m", out: join(tmp, `prog-${++n}`), prNum: "42" }, TEMPLATES)
      assert.ok(ready.ok && !ready.skipped, `the door must materialize: ${JSON.stringify(ready)}`)
      const configPath = join(ready.dir, "data", "review", "config.sh")
      assert.match(readFileSync(configPath, "utf8"), /"maxRounds":\d/, "the cold twin's hand-down carries the cap's parameter too")
      // the banner is read back THE WAY merge.sh READS IT (hooks/merge.sh:
      // `. config.sh`, then echo "$STOP_CAP_BANNER"): bash sources the
      // file. A regex over the file reads its QUOTED bytes, and the door
      // quotes an apostrophe (`'\''`, the idiom every config.sh value
      // shares) — the spent round's "the trunk's review-gate.toml" then
      // reads back mangled although the shell hands it on whole. set -u:
      // the door writes the line unconditionally ("" when unarmed), so a
      // missing line is a broken writer, never an unarmed one.
      const read = spawnSync("bash", ["-c", 'set -u; . "$1"; printf "%s" "$STOP_CAP_BANNER"', "read-banner", configPath], { encoding: "utf8" })
      assert.equal(read.status, 0, `config.sh must carry STOP_CAP_BANNER, sourcable by bash: ${read.stderr}`)
      return { dir: ready.dir, banner: read.stdout }
    }
    // what a round at the cap announces, and what the EXTRA round announces
    const announced = (x: ReturnType<typeof fixtureRepo>, round: number, max: number) => {
      const overrule = `the overrule door, AT THE LAST JUDGED HEAD: whl ship ${x.repo} --pr 42 --overrule <file.json>, every blocked finding answered with a one-line why (it merges exactly the bytes that verdict judged)`
      const limit = "A fix pushed after the cap cannot be re-reviewed yet: its head has no verdict to overrule, and this door refuses its levy"
      const exits =
        round <= max
          ? `two legal exits — (1) ${overrule}; (2) ask the owner, who may grant one more round (--extra-round, on record). ${limit}`
          : `what remains — (1) ${overrule}; (2) the verify-only exit for a pushed fix (another PR, in flight — not shipped yet); (3) the owner raising [stop] max_rounds in the trunk's review-gate.toml (a visible, versioned change). ${limit}`
      return `merge: round ${round} of max ${max} — ${round > max ? "the extra round is spent" : "the round cap is reached"}: the NEXT whl review levy on this branch will be refused. ${exits}`
    }

    // a first levy: nothing spent, max 2 → not this round
    const first = fixtureRepo(join(tmp, "first"), null, 3)
    assert.equal(materialize(first, first.heads[0]).banner, "")
    // one rejected round behind it: THIS is round 2 of max 2 → armed
    round(first, "s-r1", first.heads[0], "reject", 120)
    const armed = materialize(first, first.heads[1])
    assert.equal(armed.banner, announced(first, 2, 2))
    // an accept resets: the next levy is round 1 again
    round(first, "s-r2", first.heads[1], "accept", 60)
    assert.equal(materialize(first, first.heads[2]).banner, "")
    // the base's max_rounds = 3: one reject is round 2 of 3 (silent), two are round 3 of 3
    const three = fixtureRepo(join(tmp, "three"), "[stop]\nmax_rounds = 3\n", 3)
    round(three, "s-r1", three.heads[0], "reject", 120)
    assert.equal(materialize(three, three.heads[1]).banner, "")
    round(three, "s-r2", three.heads[1], "reject", 60)
    assert.equal(materialize(three, three.heads[2]).banner, announced(three, 3, 3))
    // the round --extra-round bought (two rejects behind it, max 2): its
    // own reject says the extra round is spent and offers only the owner
    const extra = fixtureRepo(join(tmp, "extra"), null, 3)
    round(extra, "s-r1", extra.heads[0], "reject", 120)
    round(extra, "s-r2", extra.heads[1], "reject", 60)
    const spent = materialize(extra, extra.heads[2])
    assert.equal(spent.banner, announced(extra, 3, 2))

    // WRITER ≡ READER, across the seam: each armed program's own merge
    // stage prints what the door wrote — the round at the cap, and the
    // spent extra round, whose banner carries an apostrophe that must
    // come out of config.sh whole…
    const live = fixtureRepo(join(tmp, "live"), null, 2)
    round(live, "s-r1", live.heads[0], "reject", 120)
    const program = materialize(live, "feat")
    assert.equal(program.banner, announced(live, 2, 2))
    const shapes: [string, { dir: string; banner: string }][] = [["the round at the cap", program], ["the spent extra round", spent]]
    for (const [shape, armed] of shapes) {
      writeFileSync(join(armed.dir, "data", "review", "verdict.json"), JSON.stringify({ verdict: "reject", blocked: [{ id: "s-r2-1", severity: "P1" }] }))
      const merge = spawnSync("bash", [join(armed.dir, "hooks", "merge.sh")], { cwd: tmp, encoding: "utf8" })
      assert.notEqual(merge.status, 0, `${shape}: a reject still fails the chain honestly`)
      assert.ok(merge.stderr.includes(armed.banner), `${shape}: the materialized program's merge stage prints the banner (stderr: ${merge.stderr.slice(-500)})`)
    }
    // …and when that round lands as a reject, the real door refuses the
    // next levy at the round the banner announced (materialize-only: had
    // the cap failed to refuse, nothing would be booked either)
    round(live, "s-r2", live.heads[1], "reject", 30)
    const refused = spawnSync(
      process.execPath,
      ["--experimental-strip-types", join(ROOT, "bin", "whitehartlane"), "review", live.repo, "--base", "main", "--head", "feat", "--model", "acme/m", "--pr", "42", "--out", join(tmp, "never-built")],
      { encoding: "utf8", timeout: 60_000, env: { ...process.env, AGENTIC_OS_HOME: live.home, WHL_GATE_LEDGER: join(tmp, "gate.jsonl"), WHL_GATE: "off" } },
    )
    assert.equal(refused.status, 2, `stdout: ${refused.stdout}\nstderr: ${refused.stderr}`)
    assert.match(refused.stderr, /REFUSED — round 2 of max 2/)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
