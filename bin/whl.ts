#!/usr/bin/env -S node --experimental-strip-types
import { randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { consultSession } from "../src/consult.ts"
import { abortTask, dispatchTask } from "../src/dispatcher.ts"
import { validateJobType } from "../src/jobs.ts"
import { loadModels, modelRefusal, type Level } from "../src/models.ts"
import { startStdioMcpServer } from "../src/mcp.ts"
import { runPrReview } from "../src/review.ts"
import { runSpur } from "../src/spur.ts"
import { KNOWLEDGE_SCOPES, openStore, type EffortLevel, type KnowledgeScope } from "../src/store.ts"
import { syncStaticTeams } from "../src/teams.ts"
import { diffWorktree, reapAllWorktrees, reapWorktree } from "../src/worktree.ts"

const VERSION = "2.0.0-alpha.1"

const usage = () => `whl ${VERSION} — slim multi-agent wrapper (ACP + MCP + SQLite Blackboard)\n${readFileSync(new URL("./usage.txt", import.meta.url), "utf8").trimEnd()}`
const usageError = (line: string) => { console.error(line); process.exitCode = 2 }

function takeOpt(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag)
  return i !== -1 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : undefined
}

function takeMulti(args: string[], flag: string): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && args[i + 1]) out.push(args[++i])
  }
  return out
}

const VALUE_FLAGS = new Set("--repo --cwd --level --mode --file --base --agent --effort --max-rounds --slots --topic --body --reason --job --type --author --scope".split(" "))
const CMD_FLAGS: Record<string, string> = { mcp: "", teams: "", models: "", status: "", abort: "--reason", ask: "--repo --cwd --agent --level --mode --file --show --keep --async --job --type", consult: "--skip-cache", spur: "--repo --level --effort --max-rounds --slots", review: "--repo --base --agent --level --effort --max-rounds", diff: "--stat --base", reap: "--all --force" }

function unknownFlag(args: string[], allowed: string): string | undefined {
  const ok = new Set(allowed.split(" ").filter(Boolean))
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("-") && !ok.has(args[i])) return args[i]
    if (VALUE_FLAGS.has(args[i]) && args[i + 1] && (args[i] === "--file" || !args[i + 1].startsWith("--"))) i++
  }
}

async function main() {
  const args = process.argv.slice(2)
  const cmd = args[0]
  if (cmd === "--version" || cmd === "-v") {
    console.log(VERSION)
    return
  }
  if (!cmd || args.includes("--help") || args.includes("-h")) {
    console.log(usage())
    return
  }
  if (args.includes("--model")) { console.error(modelRefusal("--model")); process.exitCode = 2; return }
  const bad = (cmd === "knowledge" || cmd in CMD_FLAGS) ? unknownFlag(args.slice(1), cmd === "knowledge" ? (args[1] === "add" ? "--topic --repo --body --job --author --scope --unlinked" : "--repo --job --all-jobs") : CMD_FLAGS[cmd]) : undefined
  if (bad) return usageError(`Unknown flag: ${bad}\n\n${usage()}`)
  if (cmd === "models") return console.log(JSON.stringify(loadModels(), null, 2))

  const store = openStore()
  try {
    syncStaticTeams(store)

    if (cmd === "mcp") {
      await startStdioMcpServer(store)
      return
    }
    if (cmd === "teams") {
      const teams = store.listTeams()
      if (!teams.length) {
        console.log("No teams registered. Add *.toml Team Cards to ~/.config/whl/teams or .whl/teams.")
        return
      }
      for (const t of teams) {
        console.log(`${t.name}\t${t.kind}\t${t.agent}\t${t.mode}\t${t.description}`)
      }
      return
    }
    if (cmd === "ask") {
      const [, to, goal, ...rest] = args
      if (!to || !goal) return usageError("Usage: whl ask <team> <goal> [--repo <dir>] [--cwd <dir>] [--agent <a>] [--level thinking|simple] [--mode readonly|worktree] [--file <p>...] [--job <id>] [--type solo|partners|seminar|council|gantt|pr-review|custom] [--show] [--keep] [--async]")
      const cwdOpt = takeOpt(rest, "--cwd")
      const res = await dispatchTask(store, {
        to,
        goal,
        repo: resolve(takeOpt(rest, "--repo") ?? process.cwd()),
        cwd: cwdOpt ? resolve(cwdOpt) : undefined,
        agent: takeOpt(rest, "--agent"),
        job_id: takeOpt(rest, "--job"),
        job_type: validateJobType(takeOpt(rest, "--type"), "--type"),
        level: takeOpt(rest, "--level") as Level | undefined,
        mode: takeOpt(rest, "--mode") as "readonly" | "worktree" | undefined,
        files: takeMulti(rest, "--file"),
        show: rest.includes("--show"),
        keep: rest.includes("--keep"),
        wait: !rest.includes("--async"),
      })
      console.log(JSON.stringify(res, null, 2))
      if (!res.ok) process.exitCode = 1
      return
    }
    if (cmd === "abort") {
      const id = args[1]
      if (!id) return usageError("Usage: whl abort <id> [--reason <text>]")
      const res = abortTask(store, id, takeOpt(args.slice(2), "--reason"))
      console.log(JSON.stringify(res, null, 2))
      if (!res.ok) process.exitCode = 1
      return
    }
    if (cmd === "status") {
      const id = args[1]
      if (id) {
        const msg = store.getMessage(id)
        const run = msg?.run_id ? store.getRun(msg.run_id) : store.getRun(id)
        console.log(JSON.stringify({ message: msg, run }, null, 2))
        return
      }
      console.log(JSON.stringify({ messages: store.listMessages(15), runs: store.listRuns(15) }, null, 2))
      return
    }
    if (cmd === "knowledge") {
      const sub = args[1]
      if (sub === "search") {
        const query = args[2] ?? "", repo = takeOpt(args.slice(3), "--repo"), jobId = takeOpt(args.slice(3), "--job")
        const hits = store.searchKnowledge(query, { repo, job_id: jobId, caller_job_id: process.env.WHL_JOB_ID || undefined, include_all_jobs: args.includes("--all-jobs") })
        if (hits.length > 0) store.recordKnowledgeReads(hits.map((h) => h.id), { run_id: process.env.WHL_RUN_ID || undefined, job_id: process.env.WHL_JOB_ID || jobId || undefined, team: process.env.WHL_TEAM || "cli", query, via: "search" })
        console.log(JSON.stringify(hits, null, 2))
        return
      }
      if (sub === "add") {
        const topic = takeOpt(args, "--topic"), repo = takeOpt(args, "--repo") ?? process.cwd(), body = takeOpt(args, "--body")
        const jobId = takeOpt(args, "--job") ?? (process.env.WHL_JOB_ID || undefined), author = takeOpt(args, "--author") ?? (process.env.WHL_TEAM || undefined)
        const rawScope = takeOpt(args, "--scope")
        if (rawScope && !KNOWLEDGE_SCOPES.includes(rawScope as KnowledgeScope)) return usageError(`Invalid --scope "${rawScope}" (expected: job | public)`)
        const scope = (rawScope as KnowledgeScope | undefined) ?? (process.env.WHL_JOB_ID ? "job" : "public")
        if (!topic || !body) return usageError("Usage: whl knowledge add --topic <t> --repo <r> --body <b> [--job <id>] [--author <name>] [--scope job|public] [--unlinked]")
        const id = `k-${randomBytes(4).toString("hex")}`
        try { store.publishKnowledge({ id, topic, repo, body, files: [], job_id: jobId, run_id: process.env.WHL_RUN_ID || undefined, author, scope, unlinked: args.includes("--unlinked") }) } catch (e) { return usageError((e as Error).message) }
        console.log(JSON.stringify({ ok: true, id, scope }))
        return
      }
    }
    if (cmd === "consult") {
      const [, team, question, ...rest] = args
      if (!team || !question) return usageError("Usage: whl consult <team> <question> [--skip-cache]")
      const res = await consultSession(store, { team, question, skip_cache: rest.includes("--skip-cache") })
      console.log(JSON.stringify(res, null, 2))
      if (!res.ok) process.exitCode = 1
      return
    }
    if (cmd === "spur") {
      const [, file, ...rest] = args
      if (!file) return usageError("Usage: whl spur <file> [--repo <dir>] ...")
      const res = await runSpur(store, resolve(file), {
        repo: resolve(takeOpt(rest, "--repo") ?? process.cwd()),
        level: takeOpt(rest, "--level") as Level | undefined,
        effort: takeOpt(rest, "--effort") as EffortLevel | undefined,
        max_rounds: takeOpt(rest, "--max-rounds") ? Number(takeOpt(rest, "--max-rounds")) : undefined,
        slots: takeOpt(rest, "--slots") ? Number(takeOpt(rest, "--slots")) : undefined,
      })
      console.log(JSON.stringify(res, null, 2))
      if (!res.ok) process.exitCode = 1
      return
    }
    if (cmd === "review") {
      const rest = args.slice(1)
      const res = await runPrReview(store, {
        repo: resolve(takeOpt(rest, "--repo") ?? process.cwd()),
        base: takeOpt(rest, "--base"),
        agent: takeOpt(rest, "--agent"),
        level: takeOpt(rest, "--level") as Level | undefined,
        effort: takeOpt(rest, "--effort") as EffortLevel | "auto" | undefined,
        max_rounds: takeOpt(rest, "--max-rounds") ? Number(takeOpt(rest, "--max-rounds")) : undefined,
      })
      console.log(JSON.stringify(res, null, 2))
      if (!res.ok || res.verdict !== "accept") process.exitCode = 1
      return
    }
    if (cmd === "diff") {
      const [, id, ...rest] = args
      if (!id) return usageError("Usage: whl diff <id> [--stat] [--base <ref>]")
      const res = diffWorktree(store, id, { statOnly: rest.includes("--stat"), base: takeOpt(rest, "--base") })
      console.log(JSON.stringify(res, null, 2))
      if (!res.ok) process.exitCode = 1
      return
    }
    if (cmd === "reap") {
      const rest = args.slice(1)
      const force = rest.includes("--force")
      const all = rest.includes("--all")
      const id = rest.find((a) => !a.startsWith("--"))
      if (!all && !id) return usageError("Usage: whl reap [<id> | --all] [--force]")
      const res = all ? reapAllWorktrees(store, { force }) : reapWorktree(store, id!, { force })
      console.log(JSON.stringify(res, null, 2))
      if (!res.ok) process.exitCode = 1
      return
    }
    usageError(`Unknown command: ${cmd}\n\n${usage()}`)
  } finally {
    if (cmd !== "mcp") store.close()
  }
}

main().catch((err) => {
  console.error((err as Error).message)
  process.exit(1)
})
