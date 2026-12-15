// src/core/atomic-file.ts — a file another process reads while this one
// writes it: write beside, rename over. A reader sees the old bytes or
// the new ones, never half of either.
import { mkdirSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export function writeFileAtomic(path: string, text: string): void {
  mkdirSync(join(path, ".."), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, text)
  renameSync(tmp, path)
}
