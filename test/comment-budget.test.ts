import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { commentLines, langOf, resolveFiles, scanFiles } from "../skills/delete-comment/count-comments.mjs"

const ROOT = join(import.meta.dirname, "..")
const COUNTER = "skills/delete-comment/count-comments.mjs"

test("comment budget: every comment-budget.json holds its section to no more comment lines than it says", () => {
  const budgets = resolveFiles(["**/comment-budget.json"], { cwd: ROOT })
  assert.ok(budgets.length > 0, "no comment-budget.json anywhere under the repo — the ratchet holds nothing")
  for (const budget of budgets) {
    const { scope, maxCommentLines }: { scope: string[]; maxCommentLines: number } = JSON.parse(readFileSync(join(ROOT, budget), "utf8"))
    assert.ok(Array.isArray(scope) && scope.length > 0 && Number.isInteger(maxCommentLines), `${budget}: wants { "scope": [globs], "maxCommentLines": N }`)
    for (const entry of scope) {
      assert.ok(resolveFiles([entry], { cwd: ROOT }).length > 0, `${budget}: scope entry ${entry} matches no file — the budget would hold vacuously; point it where the code moved`)
    }
    const { files } = scanFiles(scope, { cwd: ROOT })
    const count = files.reduce((n, f) => n + f.lines.length, 0)
    const carried = files.filter((f) => f.lines.length > 0).map((f) => `${f.file}: ${f.lines.length}`)
    assert.ok(
      count <= maxCommentLines,
      `comment budget exceeded: ${budget} — ${count} comment lines > maxCommentLines ${maxCommentLines}
${carried.join("\n")}
See them: node ${COUNTER} --lines ${scope.join(" ")}
Then delete or relocate them (a decision record → an ADR, an excuse → an issue) and lower "maxCommentLines" in ${budget} to the new count — never raise it.`,
    )
  }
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
