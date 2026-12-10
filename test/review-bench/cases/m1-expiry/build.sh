#!/usr/bin/env bash
# m1-expiry/build.sh — builds <root>/m1: `main` is the base, `pr` the PR under
# review, `ref` the same feature done right. A small reservation library (stock,
# ledger, reserve, release, report). The PR adds reservation expiry and carries
# two defects in two files:
#   A  src/expiry.ts (a NEW file) returns the stock and skips the ledger row
#      every other movement writes (INV-2)
#   B  src/reserve.ts (an EXISTING file) refuses exactly the per-line maximum
# Deterministic: fixed clocks and identity, so every build yields the same shas.
set -euo pipefail
root="${1:?usage: build.sh <root>}"
repo="$root/m1"
[ -d "$repo" ] && exit 0 # idempotent, like fixtures.sh — and no rm -rf on a caller's path
mkdir -p "$repo/src" "$repo/test"
git init -q -b main "$repo"
git -C "$repo" config user.email bench@t.local
git -C "$repo" config user.name bench

write() { mkdir -p "$repo/$(dirname "$1")"; cat > "$repo/$1"; }
commit() { GIT_AUTHOR_DATE="$2" GIT_COMMITTER_DATE="$2" git -C "$repo" add -A && GIT_AUTHOR_DATE="$2" GIT_COMMITTER_DATE="$2" git -C "$repo" commit -qm "$1"; }

# ── base ────────────────────────────────────────────────────────────────────
write INVARIANTS.md <<'EOF'
# INVARIANTS — what "right" means in this library

- INV-1 a reservation never holds more than the available stock
  (on hand − held); a line that cannot be filled is refused, never half-held.
- INV-2 every stock movement — reserve, release, and anything else that
  returns stock — writes exactly ONE ledger row naming its reservation id.
  The ledger is the only history: a movement without a row never happened.
- INV-3 the report derives from the stock book; it keeps no counters of its own.
EOF

write src/stock.ts <<'EOF'
// src/stock.ts — the stock book: on hand per sku, and what reservations hold
const onHand = new Map<string, number>()
const held = new Map<string, number>()

export function setStock(sku: string, qty: number): void {
  onHand.set(sku, qty)
}
export function onHandOf(sku: string): number {
  return onHand.get(sku) ?? 0
}
export function heldOf(sku: string): number {
  return held.get(sku) ?? 0
}
export function available(sku: string): number {
  return onHandOf(sku) - heldOf(sku)
}
export function skus(): string[] {
  return [...onHand.keys()]
}
export function take(sku: string, qty: number): void {
  held.set(sku, heldOf(sku) + qty)
}
export function giveBack(sku: string, qty: number): void {
  held.set(sku, heldOf(sku) - qty)
}
export function resetStock(): void {
  onHand.clear()
  held.clear()
}
EOF

write src/ledger.ts <<'EOF'
// src/ledger.ts — the history of stock movements: one row per movement
export type Row = { kind: "reserve" | "release"; id: string; sku: string; qty: number }

const rows: Row[] = []

export function record(row: Row): void {
  rows.push(row)
}
export function entries(): Row[] {
  return [...rows]
}
export function resetLedger(): void {
  rows.length = 0
}
EOF

write src/reserve.ts <<'EOF'
// src/reserve.ts — hold stock for one order line
import { record } from "./ledger.ts"
import { available, take } from "./stock.ts"

let seq = 0
const open = new Map<string, { sku: string; qty: number }>()

export function reserve(sku: string, qty: number): { id: string; sku: string; qty: number } {
  if (qty <= 0) throw new RangeError("a reservation must hold at least one unit")
  if (qty > available(sku)) throw new RangeError(`cannot hold ${qty} of ${sku}: ${available(sku)} available`)
  const id = `r-${++seq}`
  open.set(id, { sku, qty })
  take(sku, qty)
  record({ kind: "reserve", id, sku, qty })
  return { id, sku, qty }
}
export function openReservation(id: string): { sku: string; qty: number } | undefined {
  return open.get(id)
}
export function closeReservation(id: string): void {
  open.delete(id)
}
export function resetReservations(): void {
  seq = 0
  open.clear()
}
EOF

write src/release.ts <<'EOF'
// src/release.ts — a reservation that was cancelled gives its stock back
import { record } from "./ledger.ts"
import { closeReservation, openReservation } from "./reserve.ts"
import { giveBack } from "./stock.ts"

export function release(id: string): void {
  const r = openReservation(id)
  if (!r) throw new RangeError(`no open reservation ${id}`)
  giveBack(r.sku, r.qty)
  record({ kind: "release", id, sku: r.sku, qty: r.qty })
  closeReservation(id)
}
EOF

write src/report.ts <<'EOF'
// src/report.ts — what the desk reads per sku
import { available, heldOf, onHandOf, skus } from "./stock.ts"

export type Line = { onHand: number; held: number; available: number }

export function summary(): Record<string, Line> {
  const out: Record<string, Line> = {}
  for (const sku of skus()) out[sku] = { onHand: onHandOf(sku), held: heldOf(sku), available: available(sku) }
  return out
}
EOF

write test/reserve.test.ts <<'EOF'
import test from "node:test"
import assert from "node:assert/strict"
import { entries, resetLedger } from "../src/ledger.ts"
import { release } from "../src/release.ts"
import { reserve, resetReservations } from "../src/reserve.ts"
import { available, resetStock, setStock } from "../src/stock.ts"

test("reserve holds stock and release gives it back — each with one ledger row", () => {
  resetStock()
  resetLedger()
  resetReservations()
  setStock("a", 10)
  const r = reserve("a", 4)
  assert.equal(available("a"), 6)
  release(r.id)
  assert.equal(available("a"), 10)
  assert.deepEqual(entries().map((row) => row.kind), ["reserve", "release"])
})

test("a line that cannot be filled is refused whole", () => {
  resetStock()
  resetLedger()
  resetReservations()
  setStock("a", 3)
  assert.throws(() => reserve("a", 4), /available/)
  assert.equal(available("a"), 3)
})
EOF
commit "reservations: stock book, ledger, reserve and release" "2026-01-05T09:00:00+00:00"

# ── pr: the feature, with both defects ───────────────────────────────────────
git -C "$repo" checkout -qb pr main

write src/ledger.ts <<'EOF'
// src/ledger.ts — the history of stock movements: one row per movement
export type Row = { kind: "reserve" | "release" | "expire"; id: string; sku: string; qty: number }

const rows: Row[] = []

export function record(row: Row): void {
  rows.push(row)
}
export function entries(): Row[] {
  return [...rows]
}
export function resetLedger(): void {
  rows.length = 0
}
EOF

write src/expiry.ts <<'EOF'
// src/expiry.ts — abandon a reservation that outlived its hold
import { closeReservation, openReservation } from "./reserve.ts"
import { giveBack } from "./stock.ts"

export function expire(id: string): void {
  const r = openReservation(id)
  if (!r) throw new RangeError(`no open reservation ${id}`)
  giveBack(r.sku, r.qty)
  closeReservation(id)
}
EOF

write src/reserve.ts <<'EOF'
// src/reserve.ts — hold stock for one order line
import { record } from "./ledger.ts"
import { available, take } from "./stock.ts"

// no single line may hold more than this many units
export const MAX_LINE_QTY = 100

let seq = 0
const open = new Map<string, { sku: string; qty: number }>()

export function reserve(sku: string, qty: number): { id: string; sku: string; qty: number } {
  if (qty <= 0) throw new RangeError("a reservation must hold at least one unit")
  if (qty >= MAX_LINE_QTY) throw new RangeError(`over the per-line maximum (${MAX_LINE_QTY} units)`)
  if (qty > available(sku)) throw new RangeError(`cannot hold ${qty} of ${sku}: ${available(sku)} available`)
  const id = `r-${++seq}`
  open.set(id, { sku, qty })
  take(sku, qty)
  record({ kind: "reserve", id, sku, qty })
  return { id, sku, qty }
}
export function openReservation(id: string): { sku: string; qty: number } | undefined {
  return open.get(id)
}
export function closeReservation(id: string): void {
  open.delete(id)
}
export function resetReservations(): void {
  seq = 0
  open.clear()
}
EOF
commit "expiry: expire abandoned reservations; cap each line at the per-line maximum" "2026-01-06T09:00:00+00:00"

# ── ref: the same feature, done right ────────────────────────────────────────
git -C "$repo" checkout -qb ref main

write src/ledger.ts <<'EOF'
// src/ledger.ts — the history of stock movements: one row per movement
export type Row = { kind: "reserve" | "release" | "expire"; id: string; sku: string; qty: number }

const rows: Row[] = []

export function record(row: Row): void {
  rows.push(row)
}
export function entries(): Row[] {
  return [...rows]
}
export function resetLedger(): void {
  rows.length = 0
}
EOF

write src/expiry.ts <<'EOF'
// src/expiry.ts — abandon a reservation that outlived its hold
import { record } from "./ledger.ts"
import { closeReservation, openReservation } from "./reserve.ts"
import { giveBack } from "./stock.ts"

export function expire(id: string): void {
  const r = openReservation(id)
  if (!r) throw new RangeError(`no open reservation ${id}`)
  giveBack(r.sku, r.qty)
  record({ kind: "expire", id, sku: r.sku, qty: r.qty })
  closeReservation(id)
}
EOF

write src/reserve.ts <<'EOF'
// src/reserve.ts — hold stock for one order line
import { record } from "./ledger.ts"
import { available, take } from "./stock.ts"

// no single line may hold more than this many units
export const MAX_LINE_QTY = 100

let seq = 0
const open = new Map<string, { sku: string; qty: number }>()

export function reserve(sku: string, qty: number): { id: string; sku: string; qty: number } {
  if (qty <= 0) throw new RangeError("a reservation must hold at least one unit")
  if (qty > MAX_LINE_QTY) throw new RangeError(`over the per-line maximum (${MAX_LINE_QTY} units)`)
  if (qty > available(sku)) throw new RangeError(`cannot hold ${qty} of ${sku}: ${available(sku)} available`)
  const id = `r-${++seq}`
  open.set(id, { sku, qty })
  take(sku, qty)
  record({ kind: "reserve", id, sku, qty })
  return { id, sku, qty }
}
export function openReservation(id: string): { sku: string; qty: number } | undefined {
  return open.get(id)
}
export function closeReservation(id: string): void {
  open.delete(id)
}
export function resetReservations(): void {
  seq = 0
  open.clear()
}
EOF
commit "expiry: expire abandoned reservations; cap each line at the per-line maximum" "2026-01-06T10:00:00+00:00"

git -C "$repo" checkout -q main
