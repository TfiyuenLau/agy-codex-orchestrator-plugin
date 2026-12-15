# Gemini Gateway

Gemini Apps calls this MCP gateway to inspect registered Git projects and queue work for the local Codex or Antigravity CLI. Read tasks use temporary snapshots. Write tasks produce patches in isolated Git worktrees for local review and merge.

## Installation

Use Node.js 20 or newer, Git, and signed-in Codex and Antigravity CLIs. From this repository run `npm ci --prefix bridge` and `npm ci --prefix gemini-gateway`.

For a standalone installation, run `npm run gateway:package` and distribute the complete `dist/gemini-gateway` directory. In that directory, run `npm ci --omit=dev` and `node cli.mjs --help`. The bundle includes the compatible Codex bridge source.

## Unified CLI

From the source checkout, use `npm run agy-orch -- gateway <command>` or `node packages/cli/index.mjs gateway <command>`. The examples below use the global `agy-orch` command backed by the checkout. `codex-orch` is a supported alias. For a plugin copy install, use the checkout entry point. For a standalone bundle, run `node cli.mjs <command>` in `dist/gemini-gateway`.

```bash
agy-orch config --get --json
agy-orch config --gateway-threshold 30 --agy-account work
agy-orch watch --once --no-quota
```

`config` reads plugin and Gateway settings together. `watch` shows Gateway projects, pending AGY approvals, and pending worktree IDs alongside IDE activity in text and JSON. When using a custom Gateway state directory, pass `--gateway-data-dir` to `config` and `watch`, and `--data-dir` to `gateway` subcommands.

In the Plan A layout, `packages/core` holds shared platform, state, quota, and model routing logic. `packages/agy-worker` runs AGY reviews and worktree edits and exposes a read-only Stdio MCP server. `bridge` provides the IDE integration and Codex drivers, `gemini-gateway` handles Gemini Apps pairing and tasks, and `packages/cli` provides the unified commands.

## Pair Gemini Apps

For a Quick Tunnel, put `cloudflared` on PATH and start both processes in one terminal.

```powershell
agy-orch gateway serve --tunnel cloudflared
```

The gateway listens on `127.0.0.1:8789`, prints the assigned HTTPS MCP URL and pairing code, and stops the tunnel on Ctrl+C. A Quick Tunnel gets a new hostname on each launch. Add its new URL and pair again.

For a stable address, configure a Cloudflare Named Tunnel or Tailscale Funnel to forward your HTTPS hostname to `http://127.0.0.1:8789`. Start that forwarding service and run the gateway with its public origin.

```powershell
agy-orch gateway serve --public-url https://gateway.example.com
```

1. Copy the printed MCP URL into Gemini Apps under **Connected Apps → Custom apps**.
2. During authorization, enter the one-time code printed by the gateway. It expires after ten minutes. Ask Gemini to call `gateway_ping` to check the connection. Add `--probe-only` to either serve command for a connectivity-only trial.
3. Reuse the same public origin and data directory on restart. Registered clients and hashed refresh grants survive restarts. Refreshing extends a grant for another 14 days. Reusing a spent refresh token revokes that grant family.
4. Run `agy-orch gateway pair` locally to rotate the current pairing code, or add `--re-pair` when starting the gateway. It opens a pairing window automatically when the origin has no valid grant.

## Register and inspect a project

Register a Git repository locally. Omit patterns for a dynamic scope that follows the Git index. To choose a fixed set of tracked files, pass file paths or globs and maintain the selection with `add` and `remove`.

```powershell
agy-orch gateway project agy-orch .
agy-orch gateway project show agy-orch
agy-orch gateway project narrowed . README.md bridge/guard-policy.mjs
agy-orch gateway project add narrowed 'bridge/driver/**/*.mjs'
agy-orch gateway project remove narrowed 'bridge/driver/**/*.mjs'
agy-orch gateway threshold 25
agy-orch gateway serve --public-url https://YOUR-TUNNEL-HOST
```

Quote globs so Git expands them against tracked files. Both slash styles work. In Gemini, `project_context` returns `{ projectId, scopeMode, targetFiles, allowedVerifyCommands, git: { branch, headShort, clean } | null, pendingWorktrees, awaitingApprovals }`.

The gateway also exposes four zero-quota read-only inspection tools:

- `project_tree`: lists tracked paths and byte counts (filtering secret paths; 200 entries by default, 500 max; supports a relative `prefix`).
- `project_search({ projectId, query, regex?, caseSensitive?, prefix?, limit? })`: searches tracked files in registered scope (excluding secrets and binaries), returning relative paths, line/column numbers, match counts, and sanitized single-line previews (`<=120` chars, paths/URLs/credentials redacted).
- `project_tasks({ projectId?, status?, limit? })`: lists recent tasks and `pending_review` worktrees across Gemini chat sessions so users do not have to memorize task IDs.
- `project_git_status({ projectId, commitLimit? })`: returns branch, short HEAD, clean/dirty counts, scoped changed relative paths, and recent commit titles (no diff source or absolute paths).

## Run a task

Paste [GEM_PROMPT.md](GEM_PROMPT.md) into a custom Gemini Gem for the complete workflow. Submit read tasks with an objective and up to 12 tracked UTF-8 files of at most 32,768 bytes each and 64,000 bytes combined. For writes, set `mode: "write"`, describe the expected behavior, and select 1 to 24 target paths. New project-relative files are accepted. Write targets use the worktree directly, so the snapshot byte limits apply only to read tasks. A write starts from the repository's Git HEAD and the tracked changes carried over by the worktree manager.

Before submitting a task, call `quota_status` for the shared routing profile, live Codex model catalog, five-hour and weekly windows, Codex cooldown, and AGY model recommendations. Set the shared profile with `agy-orch config --profile balanced|quality|saver`.

- `balanced` fits the model and effort to task complexity and current quota. `quality` favors stronger justified choices when quota allows. `saver` favors Sol or Hydrogen and the lowest sufficient effort.
- Use the latest Sol as the Codex default. Use the latest Astra only for extreme multi-round stubborn bugs or top-level architecture when both quota windows support the chosen effort. Never choose Terra or Luna. Check `available[].supportedEfforts` and use at least `medium`.
- Use Hydrogen for general AGY engineering and Neon for high-tier AGY work. Use Carbon only when the user asks for it.

`submit_task` accepts optional `model`, `effort`, and `routingReason` fields. Name the worker explicitly when choosing a model. The effort field applies to Codex and accepts `medium`, `high`, `xhigh`, `max`, `ultra`, or `persistent`. Keep the routing reason within 120 characters. Task status includes the submitted routing fields.

`worker: "auto"` is the default when the caller leaves the worker unspecified. The gateway compares the lower of the five-hour and weekly remaining percentages for each pool. Codex wins ties and is used when telemetry is incomplete and its circuit is available. An eligible AGY pool can handle work when Codex is cooling down. You can also select `codex` or `agy` explicitly.

Gemini receives a task ID after validation. `gateway_task_status` waits up to 15 seconds by default for completion or approval. Set `waitSec` to 0 for immediate status or up to 25 for a longer wait. Use the same project and task IDs (or discover them via `project_tasks`) to retrieve saved results from another chat.

Up to 3 tasks run concurrently by default: read tasks and write tasks on disjoint `targetFiles` execute in parallel (for example, Codex and AGY at the same time), while tasks with overlapping `targetFiles` or targeting the same worktree automatically serialize behind the active task.

Unattended AGY work requires both the Gemini five-hour and weekly remaining percentages to exceed the threshold. If either reading is missing or low, run `agy-orch gateway pending` to see the task ID, project, objective, files, account and approval reason. Run `agy-orch gateway approve TASK_ID` to print the details and approve immediately. The gateway rechecks quota before dispatch. An approved task with an exhausted window returns the available reset time. A Codex rate limit leaves the affected task in a rate-limited state. You can ask Gemini to make a new request when ready.

The threshold defaults to 25%. If you switch the login used by AGY CLI, assign it a separate local label with `--agy-account NAME` on the `serve`, `threshold`, and `approve` commands. `--agy-model` sets the default AGY CLI model. It defaults to `gemini-4-hydrogen-high`.

## Verify and review a write

Set `verifyCommand` on a write task to run a test after the worker finishes. The default prefixes are `npm test`, `npm run test`, `node --test`, `pytest`, `cargo test`, `go test`, `npx tsc --noEmit`, `pnpm test`, and `yarn test`. Customize the list locally by quoting each complete prefix. Include any command-line options you want to authorize in the prefix. A submitted command may add literal relative arguments after those tokens.

```powershell
agy-orch gateway project allow-cmd agy-orch 'npm test' 'node --test'
agy-orch gateway worktrees
agy-orch gateway diff TASK_ID
agy-orch gateway merge TASK_ID
agy-orch gateway discard TASK_ID
```

The gateway launches verification without a shell, with a minimal environment, offline settings for common tooling, and a 60-second timeout. During worker writes, worktrees remain strictly isolated without main-checkout `node_modules` links; during the offline `verifyCommand` phase only, main-repo `node_modules` (including 1-level subpackages) are temporarily mounted and guaranteed unlinked before post-verify integrity checks. On verification failure, `verifyOutputSummary` includes a balanced, sanitized failure tail (`<=1200` chars, absolute paths/URLs/credentials redacted) so Gemini can diagnose and continue via `resumeTaskId` while the patch remains pending.

Use `resumeTaskId` on a new write task to continue from the latest pending task for the worktree. An empty target list reuses the preceding task's targets. Either worker can take the next round. Use the latest task ID for local diff, merge, or discard. A conflicting merge exits unsuccessfully and preserves the worktree for further review.

## State and permissions

State defaults to `~/.gemini-codex-gateway`. Use the same `--data-dir` for local configuration and serving. Completed summaries survive restarts. Interrupted jobs are marked when looked up and use a fresh request ID for an intentional rerun. Startup checks the recorded PID and reclaims stale locks automatically. A timed-out Codex dispatch is canceled by task ID while its snapshot is still available. If the bridge cannot confirm termination, the gateway reports the retained snapshot locally.

Gateway Codex reviews select a named read-only permission profile rooted at the task's temporary snapshot. The installed Codex CLI must support named filesystem permission profiles (verified against 0.175.0). The app-server confirms the selected profile before the turn starts. The exec fallback starts a fresh ephemeral review with strict configuration checking.

The remote tools return relative paths, status, and short summaries. `approve`, `diff`, `merge`, and `discard` remain strictly local CLI commands for review and patch application. Use only source files you intend to share with the selected CLI provider. One pairing authorizes a single operator for the configured projects.
