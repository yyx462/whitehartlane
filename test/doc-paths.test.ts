import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

// Scans AGENTS.md, CONTEXT.md, INVARIANTS.md, and skills/ for repo-relative
// paths (a slash plus a file extension, trailing slash, or `whl`) and fails
// when the named path is missing. Skipped on purpose, to keep false positives
// low: URLs, home (`~/`) and absolute paths, `$VARS`, npm packages (`@scope/pkg`),
// globs, `<placeholders>`, commands, ACP method names (`session/update`),
// `file.ts`/`other.ts` pairs, regex source, and the runtime/foreign prefixes below.

const root = join(dirname(fileURLToPath(import.meta.url)), "..")

const FILE_EXT = /\.(?:ts|mts|cts|tsx|js|mjs|cjs|jsx|md|json|toml|sh|txt|yml|yaml|css|html)$/i
const PATH_TOKEN = /(?<![A-Za-z0-9_./~$-])((?:\.{1,2}\/)?(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.*?<>-]*\/?)/g

// Paths created at runtime, on the operator machine, or in another repo.
// Keep this list short: every entry is a named exception, not a silent skip.
const RUNTIME_OR_FOREIGN_PREFIXES = [
  "node_modules/", // npm ci
  "dist/", // npm run build
  ".bear/", // origin-machine worktree config named in AGENTS.md
  ".whl/", // consumer-repo Team Cards, created beside a checkout
  "docs/agents/", // yyxSkills layout pointer in AGENTS.md, not this repo
]

function skillFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name)
    if (statSync(abs).isDirectory()) out.push(...skillFiles(abs))
    else out.push(abs)
  }
  return out
}

function scannedFiles(): string[] {
  return [
    join(root, "AGENTS.md"),
    join(root, "CONTEXT.md"),
    join(root, "INVARIANTS.md"),
    ...skillFiles(join(root, "skills")),
  ]
}

function skipToken(raw: string, line: string): boolean {
  const token = raw.replace(/[),.;:]+$/, "")
  if (!token.includes("/")) return true
  if (token.includes("://") || token.startsWith("http")) return true
  if (token.startsWith("~") || token.startsWith("/") || token.startsWith("$") || token.startsWith("@")) return true
  if (token.includes(":") || token.includes("$") || token.includes("<") || token.includes(">") || token.includes("{") || token.includes("}")) return true
  if (/[*?\[]/.test(token)) return true
  if (/\s/.test(token)) return true
  if (line.includes("yyxSkills") && token.startsWith("docs/agents/")) return true
  if (RUNTIME_OR_FOREIGN_PREFIXES.some((p) => token === p.slice(0, -1) || token.startsWith(p))) return true

  const trimmed = token.replace(/\/+$/, "")
  const parts = trimmed.split("/")
  if (parts.some((p) => p === "" || p === "." || p === "..")) return true
  // Regex source such as `/[\s/]+/` is not a repo path.
  if (parts.some((p) => p.length < 2)) return true
  // `review.ts`/`spur.ts` is two filenames, not a directory path.
  if (parts.slice(0, -1).some((p) => FILE_EXT.test(p))) return true
  const last = parts[parts.length - 1] ?? ""
  const isDir = token.endsWith("/")
  if (!isDir && !FILE_EXT.test(last) && last !== "whl") return true
  return false
}

export function missingRepoPaths(files = scannedFiles()): string[] {
  const missing: string[] = []
  for (const file of files) {
    const text = readFileSync(file, "utf8")
    const rel = relative(root, file)
    text.split("\n").forEach((line, idx) => {
      for (const match of line.matchAll(PATH_TOKEN)) {
        const raw = match[1] ?? ""
        const after = line[(match.index ?? 0) + raw.length] ?? ""
        // Shell fragments such as gui/$(id -u) and nohup/`&` are commands.
        if (after === "$" || after === "(" || after === "\\") continue
        if (after === "`" && line.slice((match.index ?? 0) + raw.length, (match.index ?? 0) + raw.length + 2) === "`&") continue
        if (skipToken(raw, line)) continue
        const token = raw.replace(/[),.;:]+$/, "").replace(/\/+$/, "")
        if (!existsSync(join(root, token))) missing.push(`${rel}:${idx + 1}: ${token}`)
      }
    })
  }
  return missing
}

test("AGENTS.md, CONTEXT.md, INVARIANTS.md, and skills/ only name repo paths that exist", () => {
  const missing = missingRepoPaths()
  assert.deepEqual(missing, [], `stale repo paths:\n${missing.join("\n")}`)
})
