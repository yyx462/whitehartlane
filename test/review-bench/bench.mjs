#!/usr/bin/env node
// bench.mjs — the thin CLI wrapper (bin/whl's house style): runs bench.ts
// under --experimental-strip-types, so one spelling works on every node the
// repo supports. `node test/review-bench/bench.mjs <verb>`.
import { spawnSync } from "node:child_process"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const r = spawnSync(process.execPath, ["--experimental-strip-types", join(here, "bench.ts"), ...process.argv.slice(2)], { stdio: "inherit" })
process.exit(r.status ?? 1)
