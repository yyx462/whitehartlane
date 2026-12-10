import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { commentLines, langOf, resolveFiles, scanFiles } from "../skills/delete-comment/count-comments.mjs"

const ROOT = join(import.meta.dirname, "..")
const BUDGET = "test/review-bench/comment-budget.json"
const COUNTER = "skills/delete-comment/count-comments.mjs"

test("comment budget: the review bench's code carries no more comment lines than its budget", () => {
  const { scope, maxCommentLines }: { scope: string[]; maxCommentLines: number } = JSON.parse(readFileSync(join(ROOT, BUDGET), "utf8"))
  for (const entry of scope) {
    assert.ok(resolveFiles([entry], { cwd: ROOT }).length > 0, `${BUDGET}: scope entry ${entry} matches no file — the budget would hold vacuously; point it where the code moved`)
  }
  const { files } = scanFiles(scope, { cwd: ROOT })
  const count = files.reduce((n, f) => n + f.lines.length, 0)
  const carried = files.filter((f) => f.lines.length > 0).map((f) => `${f.file}: ${f.lines.length}`)
  assert.ok(
    count <= maxCommentLines,
    `comment budget exceeded: ${count} comment lines > maxCommentLines ${maxCommentLines}\n${carried.join("\n")}\nSee them: node ${COUNTER} --lines ${scope.join(" ")}\nThen delete or relocate them (a decision record → an ADR, an excuse → an issue) and lower "maxCommentLines" in ${BUDGET} to the new count — never raise it.`,
  )
})

test("the counter: a comment marker inside a string, a template, a regex or a heredoc body is not a comment, and a shebang is not one either", () => {
  assert.deepEqual(
    commentLines(
      'const u = "http://x/y" // trailing\n/* a\n b */ const z = 1\n`t ${ { a: 1 }.a } // in template`\nfunction f() {\n  const q = a / b // after a division\n  const re = /["\'`]/ // after a regex\n}\n// tail\n',
      "js",
    ),
    [1, 2, 3, 6, 7, 9],
  )
  assert.deepEqual(commentLines('#!/usr/bin/env bash\nX=#foo; echo "$X" a#b ${#X}\ncat <<\'EOF\' # heredoc line\n# body is data\nEOF\necho "dq $(echo "inner # inner") end" # real\n', "shell"), [3, 6])
  assert.deepEqual(commentLines('#!/usr/bin/env python\n# comment\ns = "# not"; t = \'\'\'\n# inside triple\n\'\'\' # after\n', "python"), [2, 5])
  assert.deepEqual(commentLines('a = "# no" # yes\nm = """\n# no\n"""\n', "toml"), [1])
  assert.equal(langOf("bin/whl", "#!/usr/bin/env bash\n"), "shell")
  assert.equal(langOf("README.md", "# title\n"), null)
})
