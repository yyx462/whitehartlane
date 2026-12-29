// The one owner of the job vocabulary (INV-3): what a job may be called and typed.
const pad = (n: number) => String(n).padStart(2, "0")
export const JOB_TYPES = ["solo", "partners", "seminar", "council", "gantt", "pr-review", "custom", "history"] as const
export type JobType = (typeof JOB_TYPES)[number]
/** Generic words that say nothing about a job — a slug must say what the job does. */
export const BANNED_SLUGS = new Set(["worker", "research", "reviewer", "test", "job", "task", "spur", "default", "history"])

const JOB_ID = /^(\d{8})-(\d{6})-([a-z0-9][a-z0-9-]{2,23})$/
const CONTRACT = "YYYYMMDD-HHMMSS-<slug> (slug: 3..24 chars of [a-z0-9-], starting with a letter or digit)"

/** A caller's job type: any vocabulary word but "history", which only rows written before types existed may carry. */
export function validateJobType(raw: unknown, ctx: string): JobType | undefined {
  if (raw === undefined) return undefined
  if (raw === "history" || !JOB_TYPES.includes(raw as JobType)) {
    throw new Error(`${ctx}: unknown job_type ${JSON.stringify(raw)} — expected one of ${JOB_TYPES.filter((t) => t !== "history").join(", ")} ("history" is reserved for runs that predate job types)`)
  }
  return raw as JobType
}

/** Is this slug spoken for — a generic word, or one of the extra names handed in (the static Team Cards)? */
export function isReservedSlug(slug: string, bannedNames: Iterable<string> = []): boolean {
  return BANNED_SLUGS.has(slug) || [...bannedNames].includes(slug)
}

/** `YYYYMMDD-HHMMSS-<slug>` from local wall-clock time and a kebab slug cleaned out of the goal (leading @skills dropped). */
export function mintJobId(rawLabel: string, fallbackId: string, now = new Date()): string {
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  const slug = rawLabel.replace(/(^|\s)@[\w-]+/g, " ").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24).replace(/-+$/, "")
  return `${stamp}-${slug.length >= 3 && !isReservedSlug(slug) ? slug : `run-${fallbackId.replace(/^r-/, "")}`}`
}

/** A caller-supplied job id must already be the contract; refuses other shapes and reserved slugs. */
export function validateJobId(jobId: string, bannedNames: Iterable<string> = []): string {
  const slug = JOB_ID.exec(jobId)?.[3]
  if (!slug) throw new Error(`job_id "${jobId}" is not a valid job id: expected ${CONTRACT}, e.g. 20261224-153000-fix-modal`)
  if (isReservedSlug(slug, bannedNames)) throw new Error(`job_id "${jobId}": slug "${slug}" is reserved (a generic word or a Team Card name) — name the job for what it does, as ${CONTRACT}`)
  return jobId
}
