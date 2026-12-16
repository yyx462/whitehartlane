// round-cap-door — the hard cap at the review door (the owner's ruling:
// "2 rounds are the hard boundary. every agents should pass the review
// in 2 rounds"). The REAL bin against a fixture store, the way
// gate-auto-off-door drives the off-switch. Pinned here:
//   two rejected rounds on the lineage → the levy is REFUSED before
//   anything is booked — a receipt (round N of max, the last verdict and
//   its feedback, the two exits), a ledger refusal row, and no gate draw
//   (no decision row may promise a levy the cap refuses)
//   two laws, two keys: --force is the off-switch's and does NOT lift
//   the cap; --extra-round is the cap's own — ONE more hunting round,
//   on record (who, which lineage, which round). Under auto = false a
//   levy at the cap takes both flags; neither alone levies
//   one rejected round → the levy goes through; a dead round is not a
//   round; an accept resets the count
//   max_rounds is the BASE commit's — a PR cannot raise its own cap
//   the receipt is TRUE about the doors it names: `whl ship` overrules
//   at the last judged head and refuses at a newer one
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

const BIN = join(import.meta.dirname, "..", "..", "bin", "whitehartlane")
const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

type Fixture = { where: string; repo: string; home: string; ledger: string; baseSha: string; heads: string[] }

// main = the base (carrying the trunk's review-gate.toml when given);
// feat = `commits` round heads, the last carrying the PR's own toml
function fixture(where: string, trunkToml: string | null, featToml?: string | null, commits = 2): Fixture {
  const repo = join(where, "repo")
  mkdirSync(repo, { recursive: true })
  const g = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
  g("init", "-q", "-b", "main", ".")
  g("config", "user.email", "t@t.local")
  g("config", "user.name", "t")
  if (trunkToml !== null) writeFileSync(join(repo, "review-gate.toml"), trunkToml)
  writeFileSync(join(repo, "a.ts"), "export const a = 0\n")
  g("add", "-A")
  g("commit", "-qm", "base")
  const baseSha = g("rev-parse", "main")
  g("checkout", "-qb", "feat")
  const heads: string[] = []
  for (let i = 1; i <= commits; i++) {
    writeFileSync(join(repo, "a.ts"), `export const a = ${i}\n`)
    if (i === commits && featToml !== undefined && featToml !== null) writeFileSync(join(repo, "review-gate.toml"), featToml)
    g("add", "-A")
    g("commit", "-qm", `round ${i}`)
    heads.push(g("rev-parse", "HEAD"))
  }
  return { where, repo, home: join(where, "home"), ledger: join(where, "gate.jsonl"), baseSha, heads }
}

// one round's record in the store: <home>/sessions/<sid>/jobs/j1/run —
// a verdict with its feedback/, or (verdict "dead") a round that never
// wrote one. `ago` stagger the mtimes: the store orders rows by mtime.
function round(f: Fixture, sid: string, head: string, verdict: "reject" | "accept" | "dead", ago: number): void {
  const run = join(f.home, "sessions", sid, "jobs", "j1", "run")
  mkdirSync(run, { recursive: true })
  if (verdict === "dead") return
  const dir = join(run, "data", "review")
  mkdirSync(dir, { recursive: true })
  mkdirSync(join(run, "feedback"), { recursive: true })
  const file = join(dir, "verdict.json")
  writeFileSync(
    file,
    JSON.stringify({
      verdict,
      repo: f.repo,
      base: f.baseSha,
      head,
      blocked: verdict === "reject" ? [{ id: `${sid}-1`, severity: "P1", claim: "asserts the wrong requirement" }] : [],
    }),
  )
  const t = Date.now() / 1000 - ago
  utimesSync(file, t, t)
}
// the two rounds behind a branch AT the cap
const twoRejects = (f: Fixture): void => {
  round(f, "s-r1", f.heads[0], "reject", 120)
  round(f, "s-r2", f.heads[1], "reject", 60)
}

const jobDirs = (f: Fixture): string[] => {
  const root = join(f.home, "sessions")
  if (!existsSync(root)) return []
  return readdirSync(root)
    .flatMap((sid) => {
      const jobs = join(root, sid, "jobs")
      return existsSync(jobs) ? readdirSync(jobs).map((jid) => `${sid}/${jid}`) : []
    })
    .sort()
}
type Row = Record<string, unknown>
const ledgerRows = (f: Fixture): Row[] =>
  existsSync(f.ledger) ? readFileSync(f.ledger, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Row) : []
const extraRoundRows = (f: Fixture): Row[] => ledgerRows(f).filter((r) => r.action === "extra-round")

let levyN = 0
// the real door, levying for real against the stub orchestrator
// (test:one's AGENTIC_OS_ORCHESTRATOR) into the fixture store
function levy(f: Fixture, opts: { extra?: string[]; env?: Record<string, string> } = {}) {
  const env: Record<string, string | undefined> = { ...process.env, AGENTIC_OS_HOME: f.home, WHL_GATE_LEDGER: f.ledger, AGENTIC_OS_NOTIFY: "0", ...opts.env }
  env.WHL_GATE = "off" // the legacy full rail: no jev, straight to the door
  delete env.AGENTIC_OS_JID
  delete env.AGENTIC_OS_SID
  const out = join(f.where, `prog-${++levyN}`)
  const r = spawnSync(
    process.execPath,
    ["--experimental-strip-types", BIN, "review", f.repo, "--base", "main", "--head", "feat", "--model", "acme/m", "--out", out, "--pr", "42", ...(opts.extra ?? []), "--unattended"],
    { env, encoding: "utf8", timeout: 60_000 },
  )
  return { ...r, out }
}

// the receipt's exits: at the cap the single --extra-round is still to
// grant; past it, what remains is named and the spent flag is not offered
const exits = (f: Fixture, extra = true): string => {
  const overrule = `the overrule door, AT THE LAST JUDGED HEAD: whl ship ${f.repo} --pr 42 --overrule <file.json>, every blocked finding answered with a one-line why (it merges exactly the bytes that verdict judged)`
  const limit = "A fix pushed after the cap cannot be re-reviewed yet: its head has no verdict to overrule, and this door refuses its levy"
  return extra
    ? `two legal exits — (1) ${overrule}; (2) ask the owner, who may grant one more round (--extra-round, on record). ${limit}`
    : `what remains — (1) ${overrule}; (2) the verify-only exit for a pushed fix (another PR, in flight — not shipped yet); (3) the owner raising [stop] max_rounds in the trunk's review-gate.toml (a visible, versioned change). ${limit}`
}

test("two rejected rounds on the lineage: REFUSED before anything is booked — receipt, ledger row, no gate draw", () => {
  const tmp = mkdtempSync(join(tmpdir(), "aos-cap-refuse-"))
  try {
    // the common shape: the re-levy at the UNCHANGED last-judged head
    const f = fixture(tmp, null)
    twoRejects(f)
    // the gate is LIVE here, with a jev that leaves a mark if asked: the
    // refusal must come ahead of it
    const jev = join(tmp, "jev-stub")
    writeFileSync(jev, `#!/bin/sh\ntouch ${JSON.stringify(join(tmp, "jev-asked.txt"))}\nexit 1\n`)
    chmodSync(jev, 0o755)
    const env = { ...process.env, AGENTIC_OS_HOME: f.home, WHL_GATE_LEDGER: f.ledger, WHL_JEV_BIN: jev, AGENTIC_OS_NOTIFY: "0" }
    delete env.WHL_GATE
    const before = jobDirs(f)
    const out = join(tmp, "prog")
    const drive = (flags: string[]) =>
      spawnSync(
        process.execPath,
        ["--experimental-strip-types", BIN, "review", f.repo, "--base", "main", "--head", "feat", "--model", "acme/m", "--out", out, "--pr", "42", "--unattended", ...flags],
        { env, encoding: "utf8", timeout: 60_000 },
      )
    const r = drive([])
    assert.equal(r.status, 2, `the door must refuse, not levy (stdout: ${r.stdout})\nstderr: ${r.stderr}`)
    assert.equal(r.stdout, "", "no job, no gate receipt — nothing was booked or decided")
    const last = join(f.home, "sessions", "s-r2", "jobs", "j1", "run")
    assert.equal(
      r.stderr,
      [
        "review: REFUSED — round 2 of max 2: this branch's last 2 round(s) all rejected and [stop] max_rounds = 2 (the base commit's value; the default when absent) caps the loop — the next levy would be round 3; nothing is booked",
        `  the last verdict (reject at ${f.heads[1].slice(0, 12)}): ${join(last, "data", "review", "verdict.json")} — its feedback: ${join(last, "feedback")}/`,
        `  ${exits(f)}`,
        "",
      ].join("\n"),
    )
    assert.ok(!r.stderr.includes("--force"), "the receipt never says --force lifts the cap")
    assert.deepEqual(jobDirs(f), before, "nothing is booked")
    assert.ok(!existsSync(out), "refusals precede the build: no program dir is left behind")
    assert.ok(!existsSync(join(tmp, "jev-asked.txt")), "the cap refuses ahead of the gate — jev is never asked")
    const rows = ledgerRows(f)
    assert.equal(rows.length, 1, `one row, and it is the refusal (no decision row): ${JSON.stringify(rows)}`)
    assert.equal(rows[0].action, "refused")
    assert.match(String(rows[0].why), /^round cap — 2 of max 2 rejected round\(s\) on this branch .* — the door refused the next levy$/)
    assert.equal(rows[0].repo, f.repo)
    assert.equal(rows[0].head, "feat")

    // a --gate-only caller is refused the same way, ahead of any decision
    const only = drive(["--gate-only"])
    assert.equal(only.status, 2, `stderr: ${only.stderr}`)
    assert.match(only.stderr, /REFUSED — round 2 of max 2/)
    assert.equal(only.stdout, "", "no decision was made or promised")
    assert.ok(!existsSync(join(tmp, "jev-asked.txt")), "jev is still never asked")

    // …while the owner's --extra-round lets a --gate-only caller THROUGH
    // to the gate: a decision row, and no extra-round row — no round ran
    const granted = drive(["--gate-only", "--extra-round"])
    assert.equal(granted.status, 0, `stdout: ${granted.stdout}\nstderr: ${granted.stderr}`)
    assert.match(granted.stdout, /^gate: review/m)
    assert.ok(existsSync(join(tmp, "jev-asked.txt")), "the gate was reached and asked jev")
    assert.equal(extraRoundRows(f).length, 0, "a decision is not a round: nothing is recorded as granted")
    assert.equal(ledgerRows(f).filter((x) => "klass" in x).length, 1, "exactly the gate's own decision row")

    // the other shape: a fix pushed after round 2 — a third head nobody
    // judged is still on the capped lineage, and the receipt points at
    // the last REJECT (round 2), not at the head being levied
    const g = fixture(join(tmp, "pushed"), null, null, 3)
    twoRejects(g)
    const pushed = levy(g)
    assert.equal(pushed.status, 2, `stderr: ${pushed.stderr}`)
    assert.match(pushed.stderr, /REFUSED — round 2 of max 2/)
    assert.match(pushed.stderr, new RegExp(`the last verdict \\(reject at ${g.heads[1].slice(0, 12)}\\): ${esc(join(g.home, "sessions", "s-r2", "jobs", "j1", "run", "data", "review", "verdict.json"))}`))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test("one rejected round: the levy goes through — a dead round is not a round, an accept resets", () => {
  const tmp = mkdtempSync(join(tmpdir(), "aos-cap-under-"))
  try {
    const under = fixture(tmp, null, null, 3)
    round(under, "s-r1", under.heads[0], "reject", 120)
    // the head whose round died before writing a verdict: it spent nothing
    round(under, "s-dead", under.heads[1], "dead", 60)
    const a = levy(under)
    assert.equal(a.status, 0, `one reject is under the cap (stderr: ${a.stderr})`)
    assert.match(a.stdout, /^job: j-/m, "the levy booked its round")
    assert.deepEqual(ledgerRows(under), [], "nothing was refused and nothing was granted: no ledger row at all")

    const reset = fixture(join(tmp, "reset"), null, null, 3)
    round(reset, "s-r1", reset.heads[0], "reject", 120)
    round(reset, "s-r2", reset.heads[1], "accept", 60)
    const b = levy(reset)
    assert.equal(b.status, 0, `an accept ends the streak (stderr: ${b.stderr})`)
    assert.match(b.stdout, /^job: j-/m)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test("two laws, two keys: --force does NOT lift the cap — at the cap it is still refused, nothing booked", () => {
  const tmp = mkdtempSync(join(tmpdir(), "aos-cap-force-"))
  try {
    const f = fixture(tmp, null)
    twoRejects(f)
    const before = jobDirs(f)
    const r = levy(f, { extra: ["--force"] })
    assert.equal(r.status, 2, `--force must not buy a round (stdout: ${r.stdout})\nstderr: ${r.stderr}`)
    assert.match(r.stderr, /REFUSED — round 2 of max 2/)
    assert.doesNotMatch(r.stdout, /^job: /m, "nothing is booked")
    assert.deepEqual(jobDirs(f), before)
    assert.ok(!existsSync(r.out))
    // the off-switch's own override row (it is written whenever --force is
    // passed) and the cap's refusal — and no granted round
    const rows = ledgerRows(f)
    assert.equal(rows.length, 2, JSON.stringify(rows))
    assert.match(String(rows[0].why), /^--force override — the commissioner levied over auto = false/)
    assert.match(String(rows[1].why), /^round cap — 2 of max 2 .* — the door refused the next levy$/)
    assert.equal(extraRoundRows(f).length, 0)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test("--extra-round levies ONE more round and records who, which lineage, which round", () => {
  const tmp = mkdtempSync(join(tmpdir(), "aos-cap-extra-"))
  try {
    const f = fixture(tmp, null)
    twoRejects(f)
    const r = levy(f, { extra: ["--extra-round"], env: { OPENCODE_SESSION_ID: "ses_cap_grant" } })
    assert.equal(r.status, 0, `stderr: ${r.stderr}`)
    assert.match(r.stdout, /^job: j-/m, "the granted round is booked")
    assert.match(r.stdout, /review: --extra-round — one more round past the cap, on record \(round 3 of max 2\)/)
    const granted = extraRoundRows(f)
    assert.equal(granted.length, 1, `one row: ${JSON.stringify(ledgerRows(f))}`)
    assert.deepEqual(Object.keys(granted[0]).sort(), ["action", "baseSha", "by", "head", "headSha", "max", "repo", "round", "ts", "why"])
    assert.equal(granted[0].by, "opencode:ses_cap_grant", "WHO")
    assert.equal(granted[0].repo, f.repo, "WHICH LINEAGE")
    assert.equal(granted[0].headSha, f.heads[1])
    assert.equal(granted[0].baseSha, f.baseSha)
    assert.equal(granted[0].head, "feat")
    assert.equal(granted[0].round, 3, "WHICH ROUND")
    assert.equal(granted[0].max, 2)
    assert.match(String(granted[0].why), /^extra round — round 3 levied over the round cap \(2 of max 2 rejected round\(s\) on this branch, \[stop\] max_rounds\)$/)
    assert.equal(ledgerRows(f).length, 1, "the round ran: no refusal row beside the grant")

    // under the cap the flag overrides nothing, and the ledger says so by
    // staying empty (materialize-only: nothing is booked either way)
    const under = fixture(join(tmp, "under"), null, null, 3)
    round(under, "s-r1", under.heads[0], "reject", 60)
    const m = spawnSync(
      process.execPath,
      ["--experimental-strip-types", BIN, "review", under.repo, "--base", "main", "--head", "feat", "--model", "acme/m", "--out", join(tmp, "prog-under"), "--extra-round"],
      { encoding: "utf8", timeout: 60_000, env: { ...process.env, AGENTIC_OS_HOME: under.home, WHL_GATE_LEDGER: under.ledger, WHL_GATE: "off" } },
    )
    assert.equal(m.status, 0, `stderr: ${m.stderr}`)
    assert.match(m.stdout, /program materialized/)
    assert.deepEqual(ledgerRows(under), [], "no cap, no grant, no row")
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test("under auto = false a levy at the cap takes --force AND --extra-round — neither alone levies", () => {
  const tmp = mkdtempSync(join(tmpdir(), "aos-cap-off-"))
  try {
    const f = fixture(tmp, "auto = false\n")
    twoRejects(f)
    // the cap's key alone: the off-switch still refuses
    const a = levy(f, { extra: ["--extra-round"] })
    assert.equal(a.status, 2, `stdout: ${a.stdout}`)
    assert.match(a.stderr, /auto = false.*OFF/s)
    assert.equal(extraRoundRows(f).length, 0, "no round was granted")
    // the off-switch's key alone: the cap still refuses
    const b = levy(f, { extra: ["--force"] })
    assert.equal(b.status, 2, `stdout: ${b.stdout}`)
    assert.match(b.stderr, /REFUSED — round 2 of max 2/)
    assert.doesNotMatch(b.stdout, /^job: /m)
    assert.equal(extraRoundRows(f).length, 0)
    // both keys: the levy — one override row per law
    const c = levy(f, { extra: ["--force", "--extra-round"] })
    assert.equal(c.status, 0, `stderr: ${c.stderr}`)
    assert.match(c.stdout, /^job: j-/m)
    const rows = ledgerRows(f)
    // the ledger reads as the five events, in order (the off-switch's own
    // --force row is written whenever that flag is passed)
    const kind = (x: Row): string =>
      x.action === "extra-round" ? "extra-round" : /^round cap/.test(String(x.why)) ? "cap refusal" : /^--force override/.test(String(x.why)) ? "--force override" : "off-switch refusal"
    assert.deepEqual(
      rows.map(kind),
      ["off-switch refusal", "--force override", "cap refusal", "--force override", "extra-round"],
      JSON.stringify(rows),
    )
    assert.deepEqual(
      rows.slice(0, 4).map((x) => x.action),
      ["refused", "refused", "refused", "refused"],
    )
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test("the extra round is single-shot: once it rejected too, the door refuses again and offers only the owner", () => {
  const tmp = mkdtempSync(join(tmpdir(), "aos-cap-spent-"))
  try {
    const f = fixture(tmp, null, null, 3)
    f.heads.forEach((head, i) => round(f, `s-r${i + 1}`, head, "reject", 180 - i * 60))
    const r = levy(f, { extra: ["--extra-round"] })
    assert.equal(r.status, 2, `stdout: ${r.stdout}`)
    assert.match(r.stderr, /REFUSED — round 3 of max 2: /)
    assert.match(r.stderr, /nothing is booked — and past the one extra round --extra-round buys/)
    assert.ok(r.stderr.includes(exits(f, false)), `what remains is named in full (stderr: ${r.stderr})`)
    assert.match(r.stderr, /the owner raising \[stop\] max_rounds in the trunk's review-gate\.toml \(a visible, versioned change\)/)
    assert.doesNotMatch(r.stderr, /--extra-round, on record/, "the flag is not offered again")
    assert.doesNotMatch(r.stdout, /^job: /m, "nothing is booked")
    assert.equal(extraRoundRows(f).length, 0)
    assert.match(String(ledgerRows(f).at(-1)!.why), /\(--extra-round is spent\)$/)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test("max_rounds is the BASE commit's: 3 is honoured, and a PR cannot raise its own cap", () => {
  const tmp = mkdtempSync(join(tmpdir(), "aos-cap-seat-"))
  try {
    const three = fixture(tmp, "[stop]\nmax_rounds = 3\n", null, 3)
    round(three, "s-r1", three.heads[0], "reject", 120)
    round(three, "s-r2", three.heads[1], "reject", 60)
    const under = levy(three)
    assert.equal(under.status, 0, `two rejects are under a cap of 3 (stderr: ${under.stderr})`)
    assert.match(under.stdout, /^job: j-/m)

    const spent = fixture(join(tmp, "spent"), "[stop]\nmax_rounds = 3\n", null, 3)
    spent.heads.forEach((head, i) => round(spent, `s-r${i + 1}`, head, "reject", 180 - i * 60))
    const atCap = levy(spent)
    assert.equal(atCap.status, 2, `stderr: ${atCap.stderr}`)
    assert.match(atCap.stderr, /REFUSED — round 3 of max 3/)
    assert.match(atCap.stderr, /the next levy would be round 4/)
    assert.match(atCap.stderr, /--extra-round, on record/, "at the cap, the one extra round is still to grant")

    // the PR's own tree says 9; the base says nothing (the default 2)
    const raised = fixture(join(tmp, "raised"), null, "[stop]\nmax_rounds = 9\n", 2)
    twoRejects(raised)
    const r = levy(raised)
    assert.equal(r.status, 2, `a HEAD-only edit never answers (stdout: ${r.stdout})`)
    assert.match(r.stderr, /REFUSED — round 2 of max 2: .*max_rounds = 2 \(the base commit's value; the default when absent\)/)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

// the cap sits AHEAD of the gate and so ahead of the docs-only skip (one
// seat: behind the gate, an audited skip would ledger a row promising a
// levy the cap refuses). The skip's code is untouched — but on a capped
// lineage it never gets to speak.
test("a docs-only levy on a capped lineage is refused by the cap first — the skip's seat is behind it", () => {
  const tmp = mkdtempSync(join(tmpdir(), "aos-cap-docs-"))
  try {
    const repo = join(tmp, "repo")
    const home = join(tmp, "home")
    mkdirSync(repo, { recursive: true })
    const g = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
    g("init", "-q", "-b", "main", ".")
    g("config", "user.email", "t@t.local")
    g("config", "user.name", "t")
    writeFileSync(join(repo, "a.ts"), "export const a = 0 // docs\n")
    writeFileSync(join(repo, "README.md"), "# demo\n")
    g("add", "-A")
    g("commit", "-qm", "base")
    const baseSha = g("rev-parse", "main")
    g("checkout", "-qb", "feat")
    const heads: string[] = []
    for (const body of ["export const a = 1 // docs\n", "export const a = 2 // docs\n"]) {
      writeFileSync(join(repo, "a.ts"), body)
      g("add", "-A")
      g("commit", "-qm", "a code round")
      heads.push(g("rev-parse", "HEAD"))
    }
    // the fix: the code back to base's bytes, a doc line is all that differs
    writeFileSync(join(repo, "a.ts"), "export const a = 0 // docs\n")
    writeFileSync(join(repo, "README.md"), "# demo\n\nfixed\n")
    g("add", "-A")
    g("commit", "-qm", "docs only")
    assert.equal(g("diff", "--name-only", "main", "feat"), "README.md", "precondition: the PR is now docs-only")
    const f: Fixture = { where: tmp, repo, home, ledger: join(tmp, "gate.jsonl"), baseSha, heads }
    twoRejects(f)
    const r = levy(f)
    assert.equal(r.status, 2, `stdout: ${r.stdout}\nstderr: ${r.stderr}`)
    assert.match(r.stderr, /REFUSED — round 2 of max 2/)
    assert.doesNotMatch(r.stdout, /skip — docs-only/, "the skip never speaks on a capped lineage")
    assert.ok(!existsSync(r.out), "nothing is built")
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

// THE RECEIVER: the receipt names `whl ship … --overrule` at the last
// judged head, and says a pushed fix cannot be re-reviewed yet — run
// that door and read what it actually got, in both shapes. A recording
// gh stub answers the PR's remote head.
test("the receipt is true about its doors: whl ship overrules at the judged head and refuses at a newer one", () => {
  const tmp = mkdtempSync(join(tmpdir(), "aos-cap-exit-"))
  const drive = (name: string, commits: number) => {
    const f = fixture(join(tmp, name), null, null, commits)
    twoRejects(f)
    assert.equal(levy(f).status, 2, "precondition: the cap refused this levy")
    const gh = join(f.where, "gh")
    writeFileSync(
      gh,
      [
        "#!/bin/sh",
        // the PR's remote head is the last JUDGED head — a fix after it
        // was committed locally and never pushed
        `case "$1 $2" in "pr view") echo ${JSON.stringify(f.heads[1])} ;;`,
        `  *) printf '%s\\n' "$*" >> ${JSON.stringify(join(f.where, "gh-calls.txt"))} ;;`,
        "esac",
        "exit 0",
        "",
      ].join("\n"),
    )
    chmodSync(gh, 0o755)
    const overrule = join(f.where, "o.json")
    writeFileSync(overrule, JSON.stringify({ "s-r2-1": "the repro asserts the wrong requirement" }))
    const merged = join(f.where, "merge-happened.txt")
    const ship = (extra: string[] = []) =>
      spawnSync(
        process.execPath,
        ["--experimental-strip-types", BIN, "ship", f.repo, "--pr", "42", "--overrule", overrule, "--base", "main", "--merge-cmd", `echo merged >> ${JSON.stringify(merged)}`, ...extra],
        { encoding: "utf8", timeout: 60_000, env: { ...process.env, AGENTIC_OS_HOME: f.home, WHL_GATE_LEDGER: f.ledger, PATH: `${f.where}:${process.env.PATH}` } },
      )
    return { f, ship, merged }
  }
  try {
    // at the judged head: the exit works — merged under override
    const a = drive("at-judged-head", 2)
    const ok = a.ship()
    assert.equal(ok.status, 0, `stdout: ${ok.stdout}\nstderr: ${ok.stderr}`)
    assert.match(ok.stdout, /merged under override — 1 finding\(s\) overruled/)
    assert.ok(existsSync(a.merged), "the merge ran")

    // a newer head (the fix committed after round 2): the door has no
    // verdict to overrule there — exactly what the receipt says
    const b = drive("newer-head", 3)
    const refused = b.ship()
    assert.equal(refused.status, 2)
    assert.match(refused.stderr, /no review verdict exists for head .* — nothing to overrule; levy a review first/)
    assert.ok(!existsSync(b.merged), "nothing merged")
    // naming the judged head with the fix unpushed: the judged bytes, under override
    assert.equal(b.ship(["--head", b.f.heads[1]]).status, 0)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
