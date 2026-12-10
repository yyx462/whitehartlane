#!/usr/bin/env bash
# m2-freshness/build.sh — builds <root>/m2: `main` is the base, `pr` the PR under
# review, `ref` the same feature done right. A small HTTP cache whose two lookup
# paths (lookup, revalidate) must share ONE freshness rule (INV-1). The PR
# shortens the max-age and starts counting hits, and carries two defects in two
# files:
#   A  src/cache.ts — the new max-age is spelled inside lookup; its twin
#      revalidate is left on the old rule (the twin-path class)
#   B  src/stats.ts — the revalidate path counts one lookup twice (INV-2)
# Deterministic: fixed clocks and identity, so every build yields the same shas.
set -euo pipefail
root="${1:?usage: build.sh <root>}"
repo="$root/m2"
[ -d "$repo" ] && exit 0 # idempotent, like fixtures.sh — and no rm -rf on a caller's path
mkdir -p "$repo/src" "$repo/test"
git init -q -b main "$repo"
git -C "$repo" config user.email bench@t.local
git -C "$repo" config user.name bench

write() { mkdir -p "$repo/$(dirname "$1")"; cat > "$repo/$1"; }
commit() { GIT_AUTHOR_DATE="$2" GIT_COMMITTER_DATE="$2" git -C "$repo" add -A && GIT_AUTHOR_DATE="$2" GIT_COMMITTER_DATE="$2" git -C "$repo" commit -qm "$1"; }

write INVARIANTS.md <<'EOF'
# INVARIANTS — what "right" means in this cache

- INV-1 both lookup paths — `lookup` and `revalidate` — decide freshness
  through ONE rule: `isFresh` in src/freshness.ts. A second spelling of the
  rule is a finding even where the two happen to agree today.
- INV-2 a hit counter counts each lookup exactly once; a path that counts a
  lookup twice reports traffic that never happened.
- INV-3 the report reads `isFresh`; it keeps no freshness spelling of its own.
EOF

write src/freshness.ts <<'EOF'
// src/freshness.ts — THE freshness rule: one spelling, read by every path
export const MAX_AGE_MS = 300_000

export function isFresh(storedAt: number, now: number): boolean {
  return now - storedAt <= MAX_AGE_MS
}
EOF

write src/origin.ts <<'EOF'
// src/origin.ts — the upstream every cache miss asks
let calls = 0

export function fetchFromOrigin(key: string): string {
  calls += 1
  return `origin:${key}`
}
export function originCalls(): number {
  return calls
}
export function resetOrigin(): void {
  calls = 0
}
EOF

write src/stats.ts <<'EOF'
// src/stats.ts — hit counters per lookup path (not wired into the cache yet)
const hits = new Map<string, number>()

export function recordHit(path: string): void {
  hits.set(path, (hits.get(path) ?? 0) + 1)
}
export function hitsOf(path: string): number {
  return hits.get(path) ?? 0
}
export function resetStats(): void {
  hits.clear()
}
EOF

write src/report.ts <<'EOF'
// src/report.ts — what the desk reads per key; it reads isFresh and keeps no rule of its own
import type { Store } from "./cache.ts"
import { isFresh } from "./freshness.ts"

export function summary(store: Store, now: number): Record<string, "fresh" | "stale"> {
  const out: Record<string, "fresh" | "stale"> = {}
  for (const [key, entry] of store) out[key] = isFresh(entry.at, now) ? "fresh" : "stale"
  return out
}
EOF

write src/cache.ts <<'EOF'
// src/cache.ts — two lookup paths over one store; both decide freshness
// through isFresh (INV-1)
import { isFresh } from "./freshness.ts"

export type Entry = { at: number; value: unknown }
export type Store = Map<string, Entry>

// lookup: the value while a fresh entry exists, else undefined — the origin is never asked
export function lookup(store: Store, key: string, now: number): unknown {
  const entry = store.get(key)
  if (!entry) return undefined
  return isFresh(entry.at, now) ? entry.value : undefined
}

// revalidate: serve a fresh entry, otherwise ask the origin and store the answer
export function revalidate(store: Store, key: string, now: number, fetch: (key: string) => unknown): unknown {
  const entry = store.get(key)
  if (entry && isFresh(entry.at, now)) return entry.value
  const value = fetch(key)
  store.set(key, { at: now, value })
  return value
}
EOF

write test/cache.test.ts <<'EOF'
import test from "node:test"
import assert from "node:assert/strict"
import { lookup, revalidate } from "../src/cache.ts"

test("a fresh entry is served on both paths without asking the origin", () => {
  const store = new Map([["k", { at: 0, value: "cached" }]])
  assert.equal(lookup(store, "k", 1_000), "cached")
  assert.equal(revalidate(store, "k", 1_000, () => assert.fail("the origin was asked for a fresh entry")), "cached")
})

test("a stale entry is refetched on the revalidate path", () => {
  const store = new Map([["k", { at: 0, value: "cached" }]])
  assert.equal(revalidate(store, "k", 400_000, (key) => `origin:${key}`), "origin:k")
  assert.equal(store.get("k")?.at, 400_000)
})
EOF
commit "cache: a shared freshness rule under two lookup paths" "2026-01-05T09:00:00+00:00"

# ── pr: the feature, with both defects ───────────────────────────────────────
git -C "$repo" checkout -qb pr main

write src/stats.ts <<'EOF'
// src/stats.ts — hit counters per lookup path
const hits = new Map<string, number>()
const served = new Set<string>()

export function recordHit(path: string): void {
  hits.set(path, (hits.get(path) ?? 0) + 1)
}
// touch: remember that a key was just served
export function touch(key: string): void {
  served.add(key)
  recordHit("revalidate")
}
export function wasServed(key: string): boolean {
  return served.has(key)
}
export function hitsOf(path: string): number {
  return hits.get(path) ?? 0
}
export function resetStats(): void {
  hits.clear()
  served.clear()
}
EOF

write src/cache.ts <<'EOF'
// src/cache.ts — two lookup paths over one store
import { isFresh } from "./freshness.ts"
import { recordHit, touch } from "./stats.ts"

export type Entry = { at: number; value: unknown }
export type Store = Map<string, Entry>

// the desk's new max-age: an entry older than a minute is stale
const MAX_AGE_MS = 60_000

// lookup: the value while a fresh entry exists, else undefined — the origin is never asked
export function lookup(store: Store, key: string, now: number): unknown {
  recordHit("lookup")
  const entry = store.get(key)
  if (!entry) return undefined
  return now - entry.at <= MAX_AGE_MS ? entry.value : undefined
}

// revalidate: serve a fresh entry, otherwise ask the origin and store the answer
export function revalidate(store: Store, key: string, now: number, fetch: (key: string) => unknown): unknown {
  recordHit("revalidate")
  touch(key)
  const entry = store.get(key)
  if (entry && isFresh(entry.at, now)) return entry.value
  const value = fetch(key)
  store.set(key, { at: now, value })
  return value
}
EOF
commit "cache: shorten the max-age to 60 s and count hits per path" "2026-01-06T09:00:00+00:00"

# ── ref: the same feature, done right ────────────────────────────────────────
git -C "$repo" checkout -qb ref main

write src/stats.ts <<'EOF'
// src/stats.ts — hit counters per lookup path
const hits = new Map<string, number>()
const served = new Set<string>()

export function recordHit(path: string): void {
  hits.set(path, (hits.get(path) ?? 0) + 1)
}
// touch: remember that a key was just served
export function touch(key: string): void {
  served.add(key)
}
export function wasServed(key: string): boolean {
  return served.has(key)
}
export function hitsOf(path: string): number {
  return hits.get(path) ?? 0
}
export function resetStats(): void {
  hits.clear()
  served.clear()
}
EOF

write src/freshness.ts <<'EOF'
// src/freshness.ts — THE freshness rule: one spelling, read by every path
export const MAX_AGE_MS = 60_000

export function isFresh(storedAt: number, now: number): boolean {
  return now - storedAt <= MAX_AGE_MS
}
EOF

write src/cache.ts <<'EOF'
// src/cache.ts — two lookup paths over one store; both decide freshness
// through isFresh (INV-1)
import { isFresh } from "./freshness.ts"
import { recordHit, touch } from "./stats.ts"

export type Entry = { at: number; value: unknown }
export type Store = Map<string, Entry>

// lookup: the value while a fresh entry exists, else undefined — the origin is never asked
export function lookup(store: Store, key: string, now: number): unknown {
  recordHit("lookup")
  const entry = store.get(key)
  if (!entry) return undefined
  return isFresh(entry.at, now) ? entry.value : undefined
}

// revalidate: serve a fresh entry, otherwise ask the origin and store the answer
export function revalidate(store: Store, key: string, now: number, fetch: (key: string) => unknown): unknown {
  recordHit("revalidate")
  touch(key)
  const entry = store.get(key)
  if (entry && isFresh(entry.at, now)) return entry.value
  const value = fetch(key)
  store.set(key, { at: now, value })
  return value
}
EOF
commit "cache: shorten the max-age to 60 s and count hits per path" "2026-01-06T10:00:00+00:00"

git -C "$repo" checkout -q main
