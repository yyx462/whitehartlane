// src/doors/stop-rule.ts — the owner's stop rule (2026-11-01).
//
// "Zero findings in the whole cumulative diff" is not a reachable
// termination condition from inside a review loop: every fix adds
// surface, fresh lenses probe it, and the bar rises forever (the
// round-10 receipt: novel=7 — one fix push created seven new
// root-cause buckets). This module computes the owner-side
// diminishing-returns FACT from the PR's own round history:
//
//   novel  = root-cause buckets this round that the previous round
//            did not have (NEW mechanisms — the ratchet's measure)
//   stuck  = buckets present in BOTH of the last two rounds (an
//            unfixed finding — persistence disqualifies eligibility;
//            the loop is not diminishing, it is stuck)
//
// eligible = rounds ≥ min_rounds (good faith), no P0 in the window,
//            novel ≤ novelMax for `rounds` consecutive rounds, and
//            no stuck bucket in the window.
//
// The rule NEVER flips a verdict. It lights a banner (merge.sh's
// reject arm) and records a fact beside the override (the ship door):
// the reviewer reminds, the owner decides. Thresholds are measured
// against this repo's own round history (11 rounds replayed:
// novel≤1 ×2 with no stuck and no P0 never fires spuriously — see
// test/stop-rule.test.ts's replay fixture), never hand-picked.
//
// THE ROUND CAP (the owner's ruling, 2026-12: two rounds are the hard
// boundary) is the one [stop] parameter that refuses: at max_rounds
// rejected rounds the review door refuses the next levy. --force is the
// off-switch's key and does not lift it; --extra-round buys ONE more
// hunting round, on record. The pieces here are pure; review.ts's
// roundCapDecision composes them.
import { execFileSync } from "node:child_process"
import { parse as parseToml } from "smol-toml"

// the finding's SEAT (the cluster key): one file, one 40-line window.
// Three lenses finding the same bug land in the same bucket (the r11
// receipt: 11 findings → 7 buckets — momentum-920, principles-103 and
// questions-27 were three ids for one verdictsForBranch bug).
export type BlockedLike = { id?: string; severity?: string; location?: { file?: string; line_start?: number } }

export type StopConfig = { rounds: number; novelMax: number; minRounds: number; maxRounds: number }

export const DEFAULT_STOP: StopConfig = { rounds: 2, novelMax: 1, minRounds: 2, maxRounds: 2 }

export function bucketOf(b: BlockedLike): string {
  const file = (b.location?.file ?? "?").split("/").pop() ?? "?"
  const win = Math.floor((b.location?.line_start ?? 0) / 40)
  return `${file}:${win}`
}

export function clustersOf(blocked: BlockedLike[]): string[] {
  return [...new Set(blocked.map(bucketOf))].sort()
}

export type StopEligibility = {
  rounds: number
  novel: number
  stuck: string[]
  p0: boolean
  eligible: boolean
  why: string
}

// history = one entry per round, OLDEST FIRST, each the round's
// blocked findings. The eligibility reads the LAST cfg.rounds rounds;
// novelty/stuck are computed against each round's predecessor.
export function stopEligibility(history: BlockedLike[][], cfg: StopConfig = DEFAULT_STOP): StopEligibility {
  const rounds = history.length
  const last = history[rounds - 1] ?? []
  const prev = history[rounds - 2] ?? []
  const cur = clustersOf(last)
  const prv = clustersOf(prev)
  const novel = prev.length ? cur.filter((x) => !prv.includes(x)).length : cur.length
  const stuck = prev.length ? cur.filter((x) => prv.includes(x)) : []
  const window = history.slice(-cfg.rounds)
  const p0 = window.some((r) => r.some((b) => b.severity === "P0"))
  // per-window-round checks: every round in the window must itself be
  // quiet (novel ≤ novelMax against ITS predecessor, no stuck). The
  // FAILURES are collected — the why must speak for the decision
  // (momentum-2001 / principles-5302: a window-blocked history fell
  // through to "novel 1 > 1", a false statement the ledger recorded
  // forever beside the owner's override).
  const windowFailures: string[] = []
  window.every((r, i) => {
    const before = history[history.length - window.length + i - 1]
    if (!before) {
      windowFailures.push(`the window reaches past the first round — ${cfg.rounds} quiet rounds need ${cfg.rounds + 1} of history`)
      return false
    }
    const a = clustersOf(r), b = clustersOf(before)
    const n = b.length ? a.filter((x) => !b.includes(x)).length : a.length
    const s = b.length ? a.filter((x) => b.includes(x)) : []
    if (s.length > 0) windowFailures.push(`an earlier window round carries ${s.length} stuck bucket(s) (${s.join(", ")})`)
    else if (n > cfg.novelMax) windowFailures.push(`an earlier window round brought ${n} novel bucket(s) > ${cfg.novelMax}`)
    return s.length === 0 && n <= cfg.novelMax
  })
  const eligible = rounds >= cfg.minRounds && !p0 && novel <= cfg.novelMax && stuck.length === 0 && windowFailures.length === 0
  const why = eligible
    ? `eligible — novel ${novel} ≤ ${cfg.novelMax} for ${cfg.rounds} consecutive round(s), no P0, no stuck bucket, ${rounds} round(s) of good faith`
    : rounds < cfg.minRounds
      ? `not eligible — round ${rounds} of min ${cfg.minRounds}: good faith comes first`
      : p0
        ? `not eligible — a P0 sits in the last ${cfg.rounds} round(s)`
        : stuck.length > 0
          ? `not eligible — ${stuck.length} stuck bucket(s) (${stuck.join(", ")}): a finding persisting across rounds is not diminishing returns, it is unfinished work`
          : windowFailures.length > 0
            ? `not eligible — ${windowFailures[0]}`
            : `not eligible — novel ${novel} > ${cfg.novelMax} (new mechanisms keep appearing; the loop is not diminishing)`
  return { rounds, novel, stuck, p0, eligible, why }
}

// the OWNER's parameters ride the TRUSTED side — the BASE commit's
// review-gate.toml [stop] block — exactly the band's seat
// (momentum-910): a PR cannot loosen the rule that ends its own
// review. A base with no contract means the measured defaults.
export function stopConfigOf(repo: string, opts: { base?: string } = {}): StopConfig {
  if (!opts.base) return DEFAULT_STOP
  try {
    const raw = execFileSync("git", ["-C", repo, "show", `${opts.base}:review-gate.toml`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
    const t = parseToml(raw) as { stop?: { rounds?: unknown; novel_max?: unknown; min_rounds?: unknown; max_rounds?: unknown } }
    const s = t.stop ?? {}
    const num = (v: unknown, d: number) => (typeof v === "number" && v >= 1 ? Math.floor(v) : d)
    return {
      rounds: num(s.rounds, DEFAULT_STOP.rounds),
      novelMax: num(s.novel_max, DEFAULT_STOP.novelMax),
      minRounds: num(s.min_rounds, DEFAULT_STOP.minRounds),
      maxRounds: num(s.max_rounds, DEFAULT_STOP.maxRounds),
    }
  } catch {
    return DEFAULT_STOP
  }
}

// the cap's counter: verdicts = the branch's rows, NEWEST FIRST (the
// order verdictsForBranch hands them). ROUNDS ARE ROWS — a re-levy at
// unchanged bytes that rejected again spent a round. Only an accept
// stops the count; a row with no usable verdict (a dead round) is
// transparent: it neither counts nor resets.
export function rejectedRounds(verdicts: ReadonlyArray<{ verdict?: string }>): number {
  let n = 0
  for (const v of verdicts) {
    if (v.verdict === "accept") break
    if (v.verdict === "reject") n++
  }
  return n
}

// the cap's exits — ONE text for the door's receipt and the merge stage's
// banner. Honest about today's state: the overrule door works at the last
// judged head only, and a fix pushed after the cap cannot be re-reviewed
// yet. `extra`: the single --extra-round is still to grant (the branch
// sits AT the cap). Past it the door refuses again and names what remains.
export function capExits(repo: string, pr?: string, opts: { extra?: boolean } = {}): string {
  const overrule = `the overrule door, AT THE LAST JUDGED HEAD: whl ship ${repo} --pr ${pr ?? "<n>"} --overrule <file.json>, every blocked finding answered with a one-line why (it merges exactly the bytes that verdict judged)`
  const limit = "A fix pushed after the cap cannot be re-reviewed yet: its head has no verdict to overrule, and this door refuses its levy"
  return opts.extra
    ? `two legal exits — (1) ${overrule}; (2) ask the owner, who may grant one more round (--extra-round, on record). ${limit}`
    : `what remains — (1) ${overrule}; (2) the verify-only exit for a pushed fix (another PR, in flight — not shipped yet); (3) the owner raising [stop] max_rounds in the trunk's review-gate.toml (a visible, versioned change). ${limit}`
}

// the door's refusal receipt (the bin prints it as `review: ${…}`)
export function capRefusal(opts: {
  rejected: number
  max: number
  extra: boolean
  verdictPath: string
  head?: string
  feedbackDir?: string
  repo: string
  pr?: string
}): string {
  return [
    `REFUSED — round ${opts.rejected} of max ${opts.max}: this branch's last ${opts.rejected} round(s) all rejected and [stop] max_rounds = ${opts.max} (the base commit's value; the default when absent) caps the loop — the next levy would be round ${opts.rejected + 1}; nothing is booked${opts.extra ? "" : " — and past the one extra round --extra-round buys"}`,
    `  the last verdict (reject${opts.head ? ` at ${opts.head.slice(0, 12)}` : ""}): ${opts.verdictPath}${opts.feedbackDir ? ` — its feedback: ${opts.feedbackDir}/` : ""}`,
    `  ${capExits(opts.repo, opts.pr, { extra: opts.extra })}`,
  ].join("\n")
}

// the merge stage's banner: "" unless this levy is the last allowed round
// or the extra round after it (ONE seat for that threshold) — merge.sh's
// reject arm prints what the door armed
export function capBanner(opts: { round: number; max: number; repo: string; pr?: string }): string {
  if (opts.round < opts.max) return ""
  const spent = opts.round > opts.max
  return `merge: round ${opts.round} of max ${opts.max} — ${spent ? "the extra round is spent" : "the round cap is reached"}: the NEXT whl review levy on this branch will be refused. ${capExits(opts.repo, opts.pr, { extra: !spent })}`
}
