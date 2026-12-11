// teardown — the run's END owns its labs (#278, the 2026-11-03 receipt:
// 64 review-worktree registrations accumulated in .bear because teardown
// lived ONLY in merge.sh's EXIT trap — every round that died before the
// merge stage retired its PANES honestly and left its base/head labs
// behind, two registrations per round, forever). The labs are
// regenerable from the SHAs intake pins in config.sh; the words
// (verdict, findings, feedback) live outside them and never ride this.
//
// The ordering is PR #260's, unchanged and load-bearing: repros ride
// out to data/review/repros/ FIRST (the fixer's adoption contract
// reads them there), the checkout dirs go SECOND, `worktree prune`
// LAST (prune before rm leaves stale metadata and the next
// `worktree add` dies with 128 — intake's own re-entry law inverted).
// Teardown is INFRA: every step guarded, it never changes a verdict,
// and a teardown failure is a log line, never a failed run.
//
// retirePanesVerified is #119's other half: abort used to run
// `shep retire` inside a swallowed catch and then book the pane dead
// anyway — a refused retire read as success and the real pane lived
// on as a zombie (eight of them survived overnight, 2026-10-14). A
// retire that fails prunes the ledger and retries ONCE; a pane that
// still refuses comes back NAMED, and the caller prints it loudly —
// a booked death must never be silent. It was still booked, though:
// keeper-0001 made the pass census-verified (below) — a pane herdr
// still lists is never `closed`, so the caller has nothing true to
// book dead.
import { execFileSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { join, sep } from "node:path"
import { jsonAt } from "../doors/runners.ts"

export type LabsReceipt = {
  rodeOut: number // repro test files preserved under repros/
  removed: string[] // lab dirs removed (relative names)
  pruned: boolean // the repo's worktree metadata pruned
  repo?: string
}

// the repo the labs were minted from — config.sh is the review
// program's single config (intake writes it; every hook sources it)
function repoOf(review: string): string | undefined {
  try {
    const cfg = readFileSync(join(review, "config.sh"), "utf8")
    return cfg.match(/^REPO='(.*)'$/m)?.[1]
  } catch {
    return undefined
  }
}

export function teardownReviewLabs(taskDir: string): LabsReceipt | null {
  const review = join(taskDir, "data", "review")
  const head = join(review, "head")
  const base = join(review, "base")
  if (!existsSync(head) && !existsSync(base)) return null // not a review run, or already torn down
  const receipt: LabsReceipt = { rodeOut: 0, removed: [], pruned: false, repo: repoOf(review) }
  // the ride-out (#260): the corpus the lenses wrote into the head lab
  // is the fixer's adoption seat — it survives the lab, verbatim
  try {
    const corpus = join(head, "test", "review")
    if (existsSync(corpus)) {
      const repros = join(review, "repros", "test", "review")
      rmSync(join(review, "repros"), { recursive: true, force: true })
      mkdirSync(repros, { recursive: true })
      cpSync(corpus, repros, { recursive: true })
      receipt.rodeOut = readdirSync(repros).filter((f) => f.endsWith(".test.ts")).length
    }
  } catch {
    /* infra — the labs still go; the corpus was unreadable */
  }
  for (const [name, dir] of [
    ["head", head],
    ["base", base],
  ] as const) {
    if (existsSync(dir)) {
      try {
        rmSync(dir, { recursive: true, force: true })
        receipt.removed.push(name)
      } catch {
        /* a locked checkout is a log line, not a failed run */
      }
    }
  }
  if (receipt.repo) {
    try {
      execFileSync("git", ["-C", receipt.repo, "worktree", "prune"], { timeout: 15_000 })
      receipt.pruned = true
    } catch {
      /* prune is best-effort; the next intake prunes again */
    }
  }
  return receipt
}

// #119 — a retire that can fail, named. The runner is injectable so
// tests drive a fake shep; production passes execFileSync. The optional
// env re-scopes ONE call (keeper-0001): shep's ledgers are per scope,
// and SHEP_SCOPE is the door into another scope's ledger.
export type PaneRunner = (args: string[], env?: Record<string, string>) => { status: number; stdout: string; stderr: string }

// THE CLOSE PASS (keeper-0001 — the 2026-12-10 receipt: nine lens panes
// of j-fba838 / j-308d53 / j-bb6f36 refused `shep retire` with `not in
// ledger`, abort printed the loud line, and booked all nine dead). The
// rows existed — in the ledger of scope wJ-p3J, the pane the orchestrator
// was born from. shep keeps ONE LEDGER PER SCOPE (SHEP_SCOPE, else
// HERDR_PANE_ID), so a retire run from the aborting pane reads whoever's
// ledger that pane owns, never the fleet's. The first wrong decision was
// asking a ledger what is alive: no birth-side booking can know which
// pane an abort will run from, so no row can be booked where the refusal
// looks. "Alive" is herdr's census — the source of truth under both shep
// and whl — and a pane closes through whichever door reaches it:
//   1. shep, in the caller's scope (#119's ladder: prune, retry ONCE)
//   2. shep, in the scope whose ledger holds the row (`shep status --all`)
//   3. herdr itself, by pane id — booked on the Job, or read off the row
// (a pane the census never listed is already gone: the census is the
// receipt). Then the census is read again, ONCE: a pane herdr still
// lists is not closed, whatever any tool answered — it comes back NAMED,
// with the command that still can, and the caller must not book it dead.
// With `under` set (the Job's OWN run dir — store.ts ownsRunDir decides
// which dir that may be), every live pane standing in it is the Job's —
// booked or not (a birth interrupted between `shep record` and
// attachPane); without `herdr` the pass has no census and trusts the
// tools' own receipts, nothing more. `keep` is the caller's own pane: the
// verb runs in it, so it is never closed — it comes back NAMED instead.
export type PaneTarget = { label: string; pane?: string }

// a pane the pass could not close — NAMED, with the command that still can
export type RefusedPane = { label: string; pane?: string; why: string; fix: string }

export type RetireOptions = {
  // the Job's own bookings — gives a label its pane id
  panes?: PaneTarget[]
  // herdr, the census: absent = receipts only (nothing read, nothing closed by hand)
  herdr?: PaneRunner
  // the Job's own run dir — every live pane standing in it is the Job's
  under?: string
  // the caller's own pane id — never closed (the command runs in it)
  keep?: string
}

type CensusPane = { pane_id: string; cwd?: string; foreground_cwd?: string }

// herdr's census, or null when it cannot be read (no herdr injected,
// server down, contract drift)
function census(herdr?: PaneRunner): CensusPane[] | null {
  if (!herdr) return null
  const r = herdr(["pane", "list"])
  if (r.status !== 0) return null
  return jsonAt(r.stdout, (d) => {
    const panes = (d as { result?: { panes?: unknown } })?.result?.panes
    return Array.isArray(panes) ? (panes as CensusPane[]).filter((p) => typeof p?.pane_id === "string") : null
  })
}

// is this pane standing in `root`? Both spellings of a symlinked path
// count (/var/… and its realpath /private/var/…) — the census reports
// the cwd herdr was given, the record holds the path whl built
function standsIn(p: CensusPane, root: string | undefined): boolean {
  if (!root) return false
  const real = (x: string): string => {
    try {
      return realpathSync(x)
    } catch {
      return x
    }
  }
  const bases = [root, real(root)]
  return [p.cwd, p.foreground_cwd]
    .filter((c): c is string => Boolean(c))
    .some((c) => [c, real(c)].some((x) => bases.some((b) => x === b || x.startsWith(b.endsWith(sep) ? b : b + sep))))
}

// shep's address book across scopes — `shep status --all`: a `scope: <id>`
// header, then that scope's `name pane state since` rows
type LedgerRow = { label: string; pane: string; scope: string }
function ledgerRows(run: PaneRunner): LedgerRow[] {
  const r = run(["status", "--all"])
  if (r.status !== 0) return []
  const rows: LedgerRow[] = []
  let scope = ""
  for (const raw of r.stdout.split("\n")) {
    const line = raw.trim()
    if (line.startsWith("scope:")) {
      scope = line.split(/\s+/)[1] ?? ""
      continue
    }
    if (!line || line.startsWith("name ") || line.startsWith("status:")) continue
    const [label, pane] = line.split(/\s+/)
    if (label && pane) rows.push({ label, pane, scope })
  }
  return rows
}

const firstLine = (out: string, fallback: string): string => out.split("\n").find(Boolean) ?? fallback

// herdr itself: interrupt the agent first (shep's own retire order — an
// interrupted opencode leaves a bare shell, the pane still open), then
// close the pane. A pane herdr no longer knows is closed by definition.
function shutByHerdr(herdr: PaneRunner, pane: string): { ok: boolean; why: string } {
  herdr(["pane", "send-keys", pane, "ctrl+c", "ctrl+c"])
  const shut = herdr(["pane", "close", pane])
  if (shut.status === 0 || /pane_not_found/.test(`${shut.stdout}${shut.stderr}`)) return { ok: true, why: "" }
  return { ok: false, why: firstLine(`${shut.stderr}${shut.stdout}`, `herdr pane close exit ${shut.status}`) }
}

type Closed = { ok: true; label: string; pane?: string }
type Unclosed = { ok: false } & RefusedPane

export function retirePanesVerified(
  labels: string[],
  run: PaneRunner,
  opts: RetireOptions = {},
): { closed: string[]; refused: RefusedPane[] } {
  const booked = new Map((opts.panes ?? []).map((p) => [p.label, p.pane] as const))
  const targets: PaneTarget[] = labels.map((label) => ({ label, pane: booked.get(label) }))
  const before = census(opts.herdr)
  for (const p of before ?? []) {
    if (standsIn(p, opts.under) && p.pane_id !== opts.keep && !targets.some((t) => t.pane === p.pane_id)) targets.push({ label: p.pane_id, pane: p.pane_id })
  }
  const live = new Set((before ?? []).map((p) => p.pane_id))
  let rows: LedgerRow[] | null = null // the address book — read once, on the first refusal
  const out: (Closed | Unclosed)[] = []
  const unaddressed: string[] = []
  for (const t of targets) {
    let pane = t.pane
    let scope: string | undefined
    // the caller's own pane: closing it kills the verb mid-flight — it
    // stays, named, and is never booked dead
    if (pane && pane === opts.keep) {
      out.push({ ok: false, label: t.label, pane, why: "this session's own pane — the command runs in it", fix: `herdr pane close ${pane}` })
      continue
    }
    // door 1 — the tool, in the caller's scope (#119's ladder, unchanged)
    if (run(["retire", t.label]).status === 0) {
      out.push({ ok: true, label: t.label, pane })
      continue
    }
    run(["prune"])
    const again = run(["retire", t.label])
    if (again.status === 0) {
      out.push({ ok: true, label: t.label, pane })
      continue
    }
    let why = firstLine(again.stderr, `exit ${again.status}`)
    // door 2 — the tool, in the scope whose ledger holds the row. A known
    // pane id is matched BY PANE: a same-named label on a stranger's pane
    // is never this Job's address.
    rows ??= ledgerRows(run)
    const row = rows.find((x) => (pane ? x.pane === pane : x.label === t.label))
    if (row) {
      pane ??= row.pane
      scope = row.scope
      const scoped = run(["retire", row.pane], { SHEP_SCOPE: row.scope })
      if (scoped.status === 0) {
        out.push({ ok: true, label: t.label, pane })
        continue
      }
      why = firstLine(scoped.stderr, why)
    }
    // already gone: the census is the receipt
    if (pane && before && !live.has(pane)) {
      out.push({ ok: true, label: t.label, pane })
      continue
    }
    // door 3 — herdr itself
    const shut = pane && opts.herdr ? shutByHerdr(opts.herdr, pane) : null
    const fix = pane ? `herdr pane close ${pane}` : scope ? `SHEP_SCOPE=${scope} shep retire ${t.label}` : `locate it (herdr agent get ${t.label}), then herdr pane close <pane>`
    if (shut?.ok) {
      out.push({ ok: true, label: t.label, pane })
    } else if (shut) {
      out.push({ ok: false, label: t.label, pane, why: shut.why, fix })
    } else if (pane || !opts.under) {
      out.push({ ok: false, label: t.label, pane, why, fix })
    } else {
      // door 4 — no address at all (no booked pane id, no row anywhere):
      // decided after the pass, so the stragglers this very pass closes
      // are not counted against it
      unaddressed.push(t.label)
    }
  }
  // THE RECEIPT: a pane herdr still lists is alive, whatever any tool
  // answered — a receipt the census contradicts gets herdr's own door
  // ONCE, then the census decides.
  const listed = (snapshot: CensusPane[] | null, pane?: string): boolean => Boolean(snapshot && pane && snapshot.some((p) => p.pane_id === pane))
  let after = census(opts.herdr)
  let retried = false
  for (let i = 0; i < out.length; i++) {
    const o = out[i]
    if (!o.ok || !listed(after, o.pane)) continue
    retried = true
    const shut = shutByHerdr(opts.herdr!, o.pane!)
    out[i] = shut.ok ? o : { ok: false, label: o.label, pane: o.pane, why: "herdr still lists the pane after the close", fix: `herdr pane close ${o.pane}` }
  }
  if (retried) after = census(opts.herdr) // the retries have landed
  for (const label of unaddressed) {
    // once nothing of the Job's stands in its run dir (the caller's own
    // pane aside), the pane is not alive where the Job lives
    if (after && !after.some((p) => p.pane_id !== opts.keep && standsIn(p, opts.under))) out.push({ ok: true, label })
    else {
      out.push({
        ok: false,
        label,
        why: `no pane id booked and no ledger row in any scope${after ? " — a pane still stands in the Job's run dir" : " — and herdr's census is unreadable"}`,
        fix: `locate it (herdr agent get ${label}), then herdr pane close <pane>`,
      })
    }
  }
  const closed: string[] = []
  const refused: RefusedPane[] = []
  for (const o of out) {
    if (o.ok && listed(after, o.pane)) refused.push({ label: o.label, pane: o.pane, why: "herdr still lists the pane after the close", fix: `herdr pane close ${o.pane}` })
    else if (o.ok) closed.push(o.label)
    else refused.push({ label: o.label, pane: o.pane, why: o.why, fix: o.fix })
  }
  return { closed, refused }
}

// #143 — the retro closure DECISION (pure; the sweep wires it to the
// fleet). Two arms, both conservative:
//   1. a live pane whose owning Job is terminal AND NOT continuable
//      (retired/failed) closes — paused/aborted/orphaned panes stay
//      (continue rebirths them; the retro pass must never kill a
//      park's restart material).
//   2. a live pane NO Job record claims, whose label is whl's own
//      chrome — its job record is gone, so its owner can never come
//      back for it.
export type RetroJob = { id: string; state: string; panes: { label: string }[] }

export function retroClosure(
  live: { label: string }[],
  jobs: RetroJob[],
): { label: string; why: string; close: boolean }[] {
  const owners = new Map<string, RetroJob>()
  for (const j of jobs) for (const p of j.panes) if (!owners.has(p.label)) owners.set(p.label, j)
  const out: { label: string; why: string; close: boolean }[] = []
  for (const p of live) {
    const owner = owners.get(p.label)
    if (owner && (owner.state === "retired" || owner.state === "failed")) {
      out.push({ label: p.label, why: `job ${owner.id} is ${owner.state} (terminal, not continuable)`, close: true })
      continue
    }
    if (owner) continue // live, parked, or continuable — not ours to close
    if (/^(fan-out-|w-|whl-fork-|levy-)/.test(p.label)) {
      out.push({ label: p.label, why: "no Job record claims it — whl chrome with no owner", close: true })
    }
    // anything else is a foreign pane — never touched
  }
  return out
}
