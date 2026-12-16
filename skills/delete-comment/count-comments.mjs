#!/usr/bin/env node
import { readdirSync, readFileSync, statSync } from "node:fs"
import { basename, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"

const JS_EXTENSIONS = new Set(["ts", "mts", "cts", "tsx", "js", "mjs", "cjs", "jsx"])
const SHELL_WORDS = new Set(["sh", "bash", "zsh", "ksh", "dash"])
const JS_KEYWORDS_BEFORE_REGEX = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"])
const OPERAND_START = /[\p{L}\p{N}_$'"`([{+-]/u
const SKIP_DIRS = new Set([".git", "node_modules"])
const VALUE = { text: "", kind: "value" }
const PUNCT = (text) => ({ text, kind: "punct" })
const USAGE = `usage: count-comments.mjs [--lines] [--exclude <glob>]... <file | dir | glob>...
  --lines           print every comment line as <file>:<line>: <text>, then the per-file counts
  --exclude <glob>  leave matching paths out (repeatable); a bare path excludes the whole tree under it
counts the lines that carry a comment: // and /* */ in js/ts, # in shell (a shebang is not one),
python and toml, /* */ in css, <!-- --> in html. Comment markers inside strings, template
literals, regex literals and heredoc bodies are not comments. Files of another kind are skipped.`

const hasGlobChars = (p) => /[*?{]/.test(p)
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const isWordChar = (c) => c !== undefined && /[\p{L}\p{N}_$]/u.test(c)
const toPosix = (cwd, abs) => relative(cwd, abs).split(sep).join("/")

export function langOf(file, source) {
  const name = basename(file)
  const dot = name.lastIndexOf(".")
  if (dot < 0) {
    const shebang = source.split("\n", 1)[0].split(/[\s/]+/)
    if (shebang.some((w) => SHELL_WORDS.has(w))) return "shell"
    if (["node", "deno", "bun"].some((w) => shebang.includes(w))) return "js"
    if (shebang.some((w) => /^python[\d.]*$/.test(w))) return "python"
    return null
  }
  const ext = name.slice(dot + 1).toLowerCase()
  if (JS_EXTENSIONS.has(ext)) return "js"
  if (SHELL_WORDS.has(ext)) return "shell"
  if (ext === "py") return "python"
  if (ext === "toml") return "toml"
  if (ext === "css") return "css"
  if (ext === "html" || ext === "htm") return "html"
  return null
}

const endsOperand = (token) =>
  token === null ? false
  : token.kind === "punct" ? token.text === ")" || token.text === "]"
  : token.kind === "value" || !JS_KEYWORDS_BEFORE_REGEX.has(token.text)

function closesRegex(source, at) {
  let inClass = false
  for (let j = at + 1; j < source.length; j++) {
    const c = source[j]
    if (c === "\n") return false
    if (c === "\\") j += 1
    else if (c === "[") inClass = true
    else if (c === "]") inClass = false
    else if (c === "/" && !inClass && source[j + 1] !== "/") {
      let k = j + 1
      while (isWordChar(source[k])) k += 1
      while (source[k] === " " || source[k] === "\t") k += 1
      return !OPERAND_START.test(source[k] ?? "")
    }
  }
  return false
}

function jsLines(source) {
  if (source.startsWith("#!")) source = source.includes("\n") ? source.slice(source.indexOf("\n")) : ""
  const found = []
  const openTemplates = []
  let state = "code"
  let last = null
  let word = ""
  let braces = 0
  let inClass = false
  let line = 1
  let marked = false
  let leading = true
  const mark = () => {
    if (marked) return
    marked = true
    found.push(line)
  }
  for (let i = 0; i < source.length; i++) {
    const c = source[i]
    const next = source[i + 1]
    if (c === "\n") {
      const spills = state === "line" && (source[i - 1] === "\\" || (source[i - 1] === "\r" && source[i - 2] === "\\"))
      if (state === "block" || spills) mark()
      if (state === "line" && !spills) state = "code"
      line += 1
      marked = false
      leading = true
      continue
    }
    const atLineStart = leading
    if (state !== "code" || !/\s/.test(c)) leading = false
    if (state === "line" || state === "block") {
      mark()
      if (state === "block" && c === "*" && next === "/") {
        state = "code"
        i += 1
      }
      continue
    }
    if (state === "single" || state === "double") {
      if (c === "\\") {
        if (next !== "\n") i += 1
      } else if (c === (state === "single" ? "'" : '"')) {
        state = "code"
        last = VALUE
      }
      continue
    }
    if (state === "template") {
      if (c === "\\") {
        if (next !== "\n") i += 1
      } else if (c === "`") {
        state = "code"
        last = VALUE
      } else if (c === "$" && next === "{") {
        openTemplates.push(braces)
        braces = 0
        state = "code"
        last = null
        i += 1
      }
      continue
    }
    if (state === "regex") {
      if (c === "\\") {
        if (next !== "\n") i += 1
      } else if (c === "[") inClass = true
      else if (c === "]") inClass = false
      else if (c === "/" && !inClass) state = "flags"
      continue
    }
    if (state === "flags") {
      if (isWordChar(c)) continue
      state = "code"
      last = VALUE
    }
    if (word && !isWordChar(c)) {
      last = { text: word, kind: "word" }
      word = ""
    }
    if (c === "/" && next === "/") {
      mark()
      state = "line"
      i += 1
      continue
    }
    if (c === "/" && next === "*") {
      mark()
      state = "block"
      i += 1
      continue
    }
    if (c === "'" || c === '"' || c === "`") {
      state = c === "'" ? "single" : c === '"' ? "double" : "template"
      last = VALUE
      continue
    }
    if (c === "/") {
      if (!endsOperand(last) || (atLineStart && closesRegex(source, i))) {
        state = "regex"
        inClass = false
      } else last = PUNCT("/")
      continue
    }
    if (isWordChar(c)) {
      word += c
      continue
    }
    if (/\s/.test(c)) continue
    if (c === "{") braces += 1
    if (c === "}") {
      if (openTemplates.length && braces === 0) {
        braces = openTemplates.pop()
        state = "template"
        continue
      }
      braces -= 1
    }
    last = PUNCT(c)
  }
  return found
}

function shellLines(source) {
  const found = []
  const owed = []
  const frames = [{ close: null, parens: 0 }]
  const rows = source.split("\n")
  let continued = false
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r]
    if (r === 0 && row.startsWith("#!")) continue
    if (owed.length && !continued) {
      const first = owed[0]
      if ((first.dedent ? row.replace(/^\t+/, "") : row) === first.delim) owed.shift()
      continue
    }
    continued = false
    for (let j = 0; j < row.length; j++) {
      const c = row[j]
      const frame = frames[frames.length - 1]
      if (frame.close === "'" || frame.close === '"') {
        if (frame.close === '"' && c === "\\") j += 1
        else if (c === frame.close) frames.pop()
        else if (frame.close === '"' && c === "$" && row[j + 1] === "(") {
          frames.push({ close: ")", parens: 0 })
          j += 1
        } else if (frame.close === '"' && c === "`") frames.push({ close: "`", parens: 0 })
        continue
      }
      if (c === "\\") {
        if (j + 1 >= row.length) continued = true
        else j += 1
        continue
      }
      if (c === "'" || c === '"') {
        frames.push({ close: c, parens: 0 })
        continue
      }
      if (c === "$" && row[j + 1] === "(") {
        frames.push({ close: ")", parens: 0 })
        j += 1
        continue
      }
      if (c === "`") {
        if (frame.close === "`") frames.pop()
        else frames.push({ close: "`", parens: 0 })
        continue
      }
      if (c === "(") {
        frame.parens += 1
        continue
      }
      if (c === ")") {
        if (frame.parens > 0) frame.parens -= 1
        else if (frame.close === ")") frames.pop()
        continue
      }
      if (c === "<" && row[j + 1] === "<" && row[j + 2] !== "<") {
        const op = /^<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(row.slice(j))
        if (op) {
          owed.push({ delim: op[2], dedent: op[0][2] === "-" })
          j += op[0].length - 1
          continue
        }
      }
      if (c === "#" && (j === 0 || /[\s|&;()<>]/.test(row[j - 1]))) {
        found.push(r + 1)
        break
      }
    }
  }
  return found
}

function hashLines(source, { literalSingleQuotes }) {
  const found = []
  const start = source.startsWith("#!") ? source.indexOf("\n") : 0
  if (start < 0) return found
  let quote = null
  let line = 1
  for (let i = start; i < source.length; i++) {
    const c = source[i]
    if (c === "\n") {
      line += 1
      continue
    }
    if (quote) {
      if (quote.length === 3 ? source.startsWith(quote, i) : c === quote) {
        i += quote.length - 1
        quote = null
      } else if (c === "\\" && !(literalSingleQuotes && quote === "'")) i += 1
      continue
    }
    if (c === "#") {
      found.push(line)
      const end = source.indexOf("\n", i)
      if (end < 0) break
      i = end - 1
      continue
    }
    if (c === "'" || c === '"') {
      quote = source.startsWith(c.repeat(3), i) ? c.repeat(3) : c
      i += quote.length - 1
    }
  }
  return found
}

function cssLines(source) {
  const found = []
  let state = "code"
  let quote = ""
  let line = 1
  let marked = false
  const mark = () => {
    if (marked) return
    marked = true
    found.push(line)
  }
  for (let i = 0; i < source.length; i++) {
    const c = source[i]
    if (c === "\n") {
      if (state === "block") mark()
      if (state === "string") state = "code"
      line += 1
      marked = false
      continue
    }
    if (state === "block") {
      mark()
      if (c === "*" && source[i + 1] === "/") {
        state = "code"
        i += 1
      }
    } else if (state === "string") {
      if (c === "\\") i += 1
      else if (c === quote) state = "code"
    } else if (c === "/" && source[i + 1] === "*") {
      mark()
      state = "block"
      i += 1
    } else if (c === '"' || c === "'") {
      state = "string"
      quote = c
    }
  }
  return found
}

function htmlLines(source) {
  const found = []
  let open = false
  let line = 1
  let marked = false
  const mark = () => {
    if (marked) return
    marked = true
    found.push(line)
  }
  for (let i = 0; i < source.length; i++) {
    if (source[i] === "\n") {
      if (open) mark()
      line += 1
      marked = false
      continue
    }
    if (open) {
      mark()
      if (source.startsWith("-->", i)) {
        open = false
        i += 2
      }
    } else if (source.startsWith("<!--", i)) {
      open = true
      mark()
      i += 3
    }
  }
  return found
}

export function commentLines(source, lang) {
  if (lang === "js") return jsLines(source)
  if (lang === "shell") return shellLines(source)
  if (lang === "python") return hashLines(source, { literalSingleQuotes: false })
  if (lang === "toml") return hashLines(source, { literalSingleQuotes: true })
  if (lang === "css") return cssLines(source)
  if (lang === "html") return htmlLines(source)
  return []
}

function globRegExp(glob) {
  let out = "^"
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === "*") {
      if (glob[i + 1] === "*") {
        out += "(?:.*/)?"
        i += glob[i + 2] === "/" ? 2 : 1
      } else out += "[^/]*"
    } else if (c === "?") out += "[^/]"
    else if (c === "{") {
      const end = glob.indexOf("}", i)
      out += `(?:${glob.slice(i + 1, end).split(",").map(escapeRegExp).join("|")})`
      i = end
    } else out += escapeRegExp(c)
  }
  return new RegExp(`${out}$`)
}

function walk(dir, visit) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name)
    if (ent.isDirectory()) {
      if (!SKIP_DIRS.has(ent.name)) walk(p, visit)
    } else visit(p)
  }
}

export function resolveFiles(patterns, { cwd = process.cwd(), exclude = [] } = {}) {
  const out = new Set()
  const rules = exclude.map((x) => (hasGlobChars(x) ? globRegExp(x) : null))
  const add = (abs) => {
    const rel = toPosix(cwd, abs)
    if (!exclude.some((x, i) => (rules[i] ? rules[i].test(rel) : rel === x || rel.startsWith(`${x}/`)))) out.add(rel)
  }
  for (const p of patterns) {
    if (!hasGlobChars(p)) {
      const abs = resolve(cwd, p)
      if (!statSync(abs, { throwIfNoEntry: false })) continue
      if (statSync(abs).isDirectory()) walk(abs, add)
      else add(abs)
      continue
    }
    const root = resolve(cwd, ...p.split("/").slice(0, p.split("/").findIndex(hasGlobChars)))
    if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) continue
    const re = globRegExp(p)
    walk(root, (abs) => {
      if (re.test(toPosix(cwd, abs))) add(abs)
    })
  }
  return [...out].sort()
}

export function scanFiles(patterns, { cwd = process.cwd(), exclude = [] } = {}) {
  const files = []
  const skipped = {}
  for (const file of resolveFiles(patterns, { cwd, exclude })) {
    const source = readFileSync(resolve(cwd, file), "utf8")
    const lang = langOf(file, source)
    if (lang === null) {
      const name = basename(file)
      const ext = name.includes(".") ? name.slice(name.lastIndexOf(".")) : "(none)"
      skipped[ext] = (skipped[ext] ?? 0) + 1
      continue
    }
    files.push({ file, lines: commentLines(source, lang) })
  }
  return { files, skipped }
}

function main(argv) {
  const patterns = []
  const exclude = []
  let showLines = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--lines") showLines = true
    else if (a === "--exclude") exclude.push(argv[++i] ?? "")
    else if (a === "--help" || a === "-h") {
      console.log(USAGE)
      return 0
    } else if (a.startsWith("--")) {
      console.error(`count-comments: unknown flag ${a}\n${USAGE}`)
      return 2
    } else patterns.push(a)
  }
  if (patterns.length === 0) {
    console.error(USAGE)
    return 2
  }
  const { files, skipped } = scanFiles(patterns, { exclude })
  let total = 0
  let carriers = 0
  for (const f of files) {
    if (f.lines.length === 0) continue
    total += f.lines.length
    carriers += 1
    if (showLines) {
      const rows = readFileSync(resolve(f.file), "utf8").split("\n")
      for (const n of f.lines) console.log(`${f.file}:${n}: ${rows[n - 1].trimEnd()}`)
    }
    console.log(`${String(f.lines.length).padStart(6)}  ${f.file}`)
  }
  const skippedN = Object.values(skipped).reduce((n, m) => n + m, 0)
  const skippedBy = Object.entries(skipped)
    .sort()
    .map(([ext, n]) => `${ext} ${n}`)
    .join(", ")
  console.log(`TOTAL ${total} comment lines in ${carriers} files · ${files.length} files scanned` + (skippedN ? ` · ${skippedN} skipped (${skippedBy})` : ""))
  return 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2))
}
