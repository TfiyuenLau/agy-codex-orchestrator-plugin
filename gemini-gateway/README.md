# Gemini Gateway

Gemini Apps plans work and calls this MCP gateway. The gateway queues read-only work for the local Codex or Antigravity CLI and saves short results so they can be found from another conversation.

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

`config` reads plugin and Gateway settings together. `watch` shows Gateway projects and pending approval IDs alongside IDE activity. When using a custom Gateway state directory, pass `--gateway-data-dir` to `config` and `watch`, and `--data-dir` to `gateway` subcommands.

In the Plan A layout, `packages/core` holds shared platform, state, and quota logic. `packages/agy-worker` runs AGY reviews and exposes a Stdio MCP server. `bridge` provides the IDE integration and Codex drivers, `gemini-gateway` handles Gemini Apps pairing and tasks, and `packages/cli` provides the unified commands.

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

## Run and resume a task

Register the repository and the tracked files that can be sent to the worker model. These commands are run on your computer.

```powershell
agy-orch gateway project agy-orch . README.md bridge/guard-policy.mjs
agy-orch gateway project add agy-orch 'bridge/driver/**/*.mjs'
agy-orch gateway project show agy-orch
agy-orch gateway project remove agy-orch 'bridge/driver/**/*.mjs'
agy-orch gateway threshold 25
agy-orch gateway serve --public-url https://YOUR-TUNNEL-HOST
```

Quote globs so Git expands them against tracked files. Both slash styles work. The CLI previews file names and the registered byte total. A task can select up to 12 UTF-8 files of at most 32,768 bytes each and 64,000 bytes combined. An oversized selection returns a per-file byte breakdown before the task enters the queue.

In Gemini, ask the connected app to use project `agy-orch` and review `README.md`. Codex is the default worker. Ask explicitly for AGY to use Antigravity. Gemini receives a task ID after validation. `gateway_task_status` waits up to 15 seconds by default for completion or an approval request. Set `waitSec` to 0 for an immediate status or up to 25 for a longer wait. The same project and task IDs retrieve the saved result from another chat.

Unattended AGY work requires both the Gemini five-hour and weekly remaining percentages to exceed the threshold. If either reading is missing or low, run `agy-orch gateway pending` to see the task ID, project, objective, files, account and approval reason. Run `agy-orch gateway approve TASK_ID` to print the details and approve immediately. The gateway rechecks quota before dispatch. An approved task with an exhausted window returns the available reset time. A Codex rate limit leaves the affected task in a rate-limited state. You can ask Gemini to make a new request when ready.

The threshold defaults to 25%. If you switch the login used by AGY CLI, assign it a separate local label with `--agy-account NAME` on the `serve`, `threshold`, and `approve` commands. `--agy-model` sets the Gemini model slug to use in AGY CLI.

State defaults to `~/.gemini-codex-gateway`. Use the same `--data-dir` for local configuration and serving. Completed summaries survive restarts. Interrupted jobs are marked when looked up and use a fresh request ID for an intentional rerun. Startup checks the recorded PID and reclaims stale locks automatically. A timed-out Codex dispatch is canceled by task ID while its snapshot is still available. If the bridge cannot confirm termination, the gateway reports the retained snapshot locally.

Gateway Codex reviews select a named read-only permission profile rooted at the task's temporary snapshot. The installed Codex CLI must support named filesystem permission profiles (verified against 0.175.0). The app-server confirms the selected profile before the turn starts. The exec fallback starts a fresh ephemeral review with strict configuration checking.

The remote tools return relative paths, status, and short summaries. Use only source files you intend to share with the selected CLI provider. Project file selection and quota approval are local operations. One pairing authorizes a single operator for the configured projects.
