import assert from "node:assert/strict"
import test from "node:test"
import { JOB_TYPES, mintJobId, validateJobId, validateJobType } from "../src/jobs.ts"

test("mintJobId stamps local wall-clock time plus a kebab slug cleaned from the goal, @skills stripped", () => {
  // new Date(y, m, d, ...) is local time, so the expected stamp is exact in any machine's zone.
  const now = new Date(2026, 11, 24, 10, 11, 12)
  assert.equal(mintJobId("@tdd Fix the modal jank!", "r-abc12345", now), "20261224-101112-fix-the-modal-jank")
  assert.equal(mintJobId("Ship ETA dashboard v2", "r-abc12345", now), "20261224-101112-ship-eta-dashboard-v2")
})

test("mintJobId caps the slug at 24 chars and falls back to run-<runId> when nothing sayable is left", () => {
  const now = new Date(2026, 11, 24, 10, 11, 12)
  const long = mintJobId("ship the nightly eta dashboard refresh job now", "r-abc12345", now)
  assert.equal(long, "20261224-101112-ship-the-nightly-eta-das")
  assert.equal(long.split("-").slice(2).join("-").length, 24)

  for (const goal of ["@tdd @animate", "ab", "!!!", "test"]) {
    assert.equal(mintJobId(goal, "r-abc12345", now), "20261224-101112-run-abc12345", `goal ${JSON.stringify(goal)} must not mint a bare or generic slug`)
  }
  assert.equal(mintJobId("worker", "abc12345", now), "20261224-101112-run-abc12345", "the fallback id loses its r- prefix only when it has one")
})

test("validateJobId accepts the YYYYMMDD-HHMMSS-<slug> contract and names it when rejecting other shapes", () => {
  for (const ok of ["20261224-101112-fix-modal", "20261201-000000-a30", "20261231-235959-ship-the-nightly-eta-das", mintJobId("Fix the modal jank", "r-abc12345")]) {
    assert.equal(validateJobId(ok), ok)
  }
  for (const bad of [
    "worker", // no timestamp
    "job-alpha", // legacy free-form ids
    "cli-job-42",
    "r-abc12345", // a run id is not a job id
    "20261224-fix-modal", // date only
    "20261224-101112-", // no slug
    "20261224-101112-ab", // slug under 3 chars
    "20261224-101112-abcdefghijklmnopqrstuvwxy", // slug over 24 chars
    "20261224-101112-Fix-modal", // uppercase
    "20261224-101112--fix-modal", // slug must start with a letter or digit
    "20261224-101112-fix_modal", // underscore is not kebab
    " 20261224-101112-fix-modal",
  ]) {
    assert.throws(() => validateJobId(bad), /YYYYMMDD-HHMMSS-<slug>/, bad)
  }
})

test("validateJobId refuses a generic slug and any extra reserved names (Team Cards) it is handed", () => {
  for (const generic of ["worker", "research", "reviewer", "test", "job", "task", "spur", "default", "history"]) {
    assert.throws(() => validateJobId(`20261224-101112-${generic}`), /reserved/, generic)
  }
  assert.equal(validateJobId("20261224-101112-emil-ui"), "20261224-101112-emil-ui", "a Team Card name is only reserved where that card exists")
  assert.throws(() => validateJobId("20261224-101112-emil-ui", ["emil-ui", "pr-review"]), /slug "emil-ui" is reserved/)
  assert.throws(() => validateJobId("20261224-101112-pr-review", new Set(["pr-review"])), /slug "pr-review" is reserved/)
})

test("a job is typed by the fixed vocabulary; history is reserved for rows written before types existed", () => {
  assert.deepEqual(JOB_TYPES, ["solo", "partners", "seminar", "council", "gantt", "pr-review", "custom", "history"])
  assert.equal(validateJobType(undefined, "--type"), undefined, "no type is a caller decision to make later, not an error")
  for (const t of ["solo", "partners", "seminar", "council", "gantt", "pr-review", "custom"]) assert.equal(validateJobType(t, "--type"), t)
  for (const bad of ["history", "solo ", "review", "", 3, null]) {
    assert.throws(() => validateJobType(bad, "--type"), /--type: /, String(bad))
  }
  assert.throws(() => validateJobType("history", "--type"), /history/)
})
