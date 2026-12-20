<!-- yyx:repo-layout v2 -->
- Tickets live on this repo's git tracker (GitHub/Gitea issues) when it has one; `docs/tickets/` files (`NN-slug.md`) only as the no-tracker fallback. One home per ticket — never both.
- Plan pages live in `docs/plans/` — one-shot, regenerated, never status.
- ADRs in `docs/adr/`; glossary in root `CONTEXT.md`; core laws in `INVARIANTS.md`.
Shapes: see yyxSkills `docs/agents/repo-layout.md`.
<!-- /yyx:repo-layout -->

# WhiteHartLane v2 — Agent Playbook

#verify: `bash check.sh` (runs `npm run typecheck`, `npm test`, `npm run build`, built symlink CLI smoke, and enforces the core LOC `CAP` in `check.sh` across `src/*.ts`, `bin/*.ts`, and `bin/whl`).

<!-- gwt worktrees: a spawned worktree is a fresh checkout with no
     node_modules — run `npm ci` INSIDE the worktree before
     `bash check.sh` or `npm test`. Never install at the project root:
     a stray root package-lock.json/node_modules breaks `gwt verify`
     ("root entry 'package-lock.json' is not a registered worktree"). -->

<!-- commit identity: history carries exactly TWO authors, both under the
     owner's GitHub noreply email — attribution is email-only on GitHub,
     and the plus-tag form does NOT attribute:
       human:  yyx          <52618739+yyx462@users.noreply.github.com>
       agent:  yyx462-agent <52618739+yyx462@users.noreply.github.com>
     Never invent a third; never inherit a machine's global git identity.
     - On the origin machine, .bear/config defaults worktrees to the agent
       identity — agents just commit normally there, or pass:
         git -c user.name=yyx462-agent -c user.email=52618739+yyx462@users.noreply.github.com commit ...
     - Anywhere else (fresh clone, CI, another machine): set it first —
         git config user.name yyx462-agent
         git config user.email 52618739+yyx462@users.noreply.github.com
     - A pre-commit hook in .bear enforces the email allowlist on the
       origin machine; keep it in place when the bare repo is rebuilt. -->

## Standing Engineering Rules

- **Minimalism (`v2` budget):** Wrap ACP (`@agentclientprotocol/sdk`), MCP (`@modelcontextprotocol/sdk`), Node built-in SQLite (`node:sqlite`), `gwt`, `jev`, and `notify` instead of rebuilding transport, pane-scraping, or UI layers. Keep `src/*.ts` + `bin/*.ts` + `bin/whl` within the `CAP` in `check.sh`.
- **No stdout pollution in `whl mcp`:** Diagnostic output goes to `stderr` only; `stdout` is strictly MCP JSON-RPC.
- **Keep `INVARIANTS.md` laws:** Never stop a worker while `prompt()` is active (`INV-1`), refuse unknown TOML fields (`INV-2`), keep decisions single-owner (`INV-3`), report infra failures honestly (`INV-4`), take agent state from API fields (`INV-5`), one wake per commission (`INV-6`), keep ordering in the `[[stage]]` chain (`INV-7`), block merges only on twice-failing `repro_cmd` facts (`INV-8`), cut a prompt only on silence or at the hard cap (`INV-9`), name models by level and never by id (`INV-10`), read only a finished turn as an answer (`INV-11`), and brief every lens to finish (`INV-12`).
- **One seam per PR:** Keep each branch and PR focused on one change; park unrelated discoveries in issues or follow-up branches.
