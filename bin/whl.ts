#!/usr/bin/env -S node --experimental-strip-types
import { randomBytes } from "node:crypto"
import { resolve } from "node:path"
import { consultSession } from "../src/consult.ts"
import { dispatchTask } from "../src/dispatcher.ts"
import { loadModels, modelRefusal, type Level } from "../src/models.ts"
import { startStdioMcpServer } from "../src/mcp.ts"
import { runPrReview } from "../src/review.ts"
import { runSpur } from "../src/spur.ts"
import { openStore, type EffortLevel } from "../src/store.ts"
import { syncStaticTeams } from "../src/teams.ts"
import { diffWorktree, reapAllWorktrees, reapWorktree } from "../src/worktree.ts"

const VERSION = "2.0.0-alpha.1"

function usage(): string {
  return [
    `whl ${VERSION} — slim multi-agent wrapper (ACP + MCP + SQLite Blackboard)`,
    "",
    "Usage:",
    "  whl mcp                                  Start stdio MCP server",
    "  whl teams                                Sync and list static + live teams",
    "  whl models                               Print the model ladders whl may use (per agent: thinking, simple)",
    "  whl ask <team> <goal> [--repo <dir>] [--cwd <dir>] [--level thinking|simple] [--mode readonly|worktree] [--file <p>...] [--show] [--keep] [--async]",
    "  whl status [id]                          Show recent messages/runs or one message detail",
    "  whl consult <team> <question> [--skip-cache]",
    "  whl spur <file> [--repo <dir>] [--level thinking|simple] [--effort low|medium|high] [--max-rounds N] [--slots N]",
    "  whl review [--repo <dir>] [--base <ref>] [--agent <a>] [--level thinking|simple] [--effort low|medium|high|auto] [--max-rounds N]",
    "  whl diff <id> [--stat] [--base <ref>]    Show worktree diff for a run or message",
    "  whl reap [<id> | --all] [--force]        Remove finished whl worktree(s)",
    "  whl knowledge search <query> [--repo <dir>]",
    "  whl knowledge add --topic <t> --repo <r> --body <b>",
    "  whl --version | -v",
    "",
    "Models:",
    "  whl never takes a model id: --model, model =, fallback_models = are refused. A run names a LEVEL instead —",
    "  thinking (large model) or simple (small model); default: simple at effort low, else thinking.",
    "  Each level is an ordered ladder per agent in ~/.config/whl/models.toml (or $WHL_MODELS), printed by `whl models`;",
    "  --agent <a> must name a table there. A model that fails to start, or whose prompt dies, is skipped for the next rung",
    "  automatically (a model_fallback event); when every rung fails the reason lists them — fix or reorder the ladder and",
    "  rerun the same command. `whl status <runId>` shows the model each unit ran on.",
  ].join("\n")
}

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
      if (!to || !goal) {
        console.error("Usage: whl ask <team> <goal> [--repo <dir>] [--cwd <dir>] [--level thinking|simple] [--mode readonly|worktree] [--file <p>...] [--show] [--keep] [--async]")
        process.exitCode = 2
        return
      }
      const cwdOpt = takeOpt(rest, "--cwd")
      const res = await dispatchTask(store, {
        to,
        goal,
        repo: resolve(takeOpt(rest, "--repo") ?? process.cwd()),
        cwd: cwdOpt ? resolve(cwdOpt) : undefined,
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
        const query = args[2] ?? ""
        const repo = takeOpt(args.slice(3), "--repo")
        console.log(JSON.stringify(store.searchKnowledge(query, { repo }), null, 2))
        return
      }
      if (sub === "add") {
        const topic = takeOpt(args, "--topic")
        const repo = takeOpt(args, "--repo") ?? process.cwd()
        const body = takeOpt(args, "--body")
        if (!topic || !body) {
          console.error("Usage: whl knowledge add --topic <t> --repo <r> --body <b>")
          process.exitCode = 2
          return
        }
        const id = `k-${randomBytes(4).toString("hex")}`
        store.publishKnowledge({ id, topic, repo, body, files: [] })
        console.log(JSON.stringify({ ok: true, id }))
        return
      }
    }
    if (cmd === "consult") {
      const [, team, question, ...rest] = args
      if (!team || !question) {
        console.error("Usage: whl consult <team> <question> [--skip-cache]")
        process.exitCode = 2
        return
      }
      const res = await consultSession(store, { team, question, skip_cache: rest.includes("--skip-cache") })
      console.log(JSON.stringify(res, null, 2))
      if (!res.ok) process.exitCode = 1
      return
    }
    if (cmd === "spur") {
      const [, file, ...rest] = args
      if (!file) { console.error("Usage: whl spur <file> [--repo <dir>] ..."); process.exitCode = 2; return }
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
      if (!id) { console.error("Usage: whl diff <id> [--stat] [--base <ref>]"); process.exitCode = 2; return }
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
      if (!all && !id) { console.error("Usage: whl reap [<id> | --all] [--force]"); process.exitCode = 2; return }
      const res = all ? reapAllWorktrees(store, { force }) : reapWorktree(store, id!, { force })
      console.log(JSON.stringify(res, null, 2))
      if (!res.ok) process.exitCode = 1
      return
    }
    console.error(`Unknown command: ${cmd}\n\n${usage()}`)
    process.exitCode = 2
  } finally {
    if (cmd !== "mcp") store.close()
  }
}

main().catch((err) => {
  console.error((err as Error).message)
  process.exit(1)
})
