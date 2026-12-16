#!/usr/bin/env node
import { spawnSync } from "node:child_process"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const r = spawnSync(process.execPath, ["--experimental-strip-types", join(here, "bench.ts"), ...process.argv.slice(2)], { stdio: "inherit" })
process.exit(r.status ?? 1)
