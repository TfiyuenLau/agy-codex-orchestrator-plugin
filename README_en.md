<div align="center">

<img src="assets/logo.svg" alt="codex-orchestrator logo" width="84" height="84" />

# codex-orchestrator

**Standalone `/agy-orch` Heterogeneous 1-Hop Orchestration Mode for Antigravity**

Coordinate a single **Antigravity Superagent** with **native AGY subagents (Gemini family)**, **reverse Gemini Web subagents (`gemini-web` MCP)**, and **offline Codex CLI workers (OpenAI Codex family)** — quota-aware, event-driven, conversation-isolated, zero always-on rules, zero HTTP ports.

[![Version](https://img.shields.io/badge/version-1.5.0-111827?style=flat-square)](plugin.json)
[![Node](https://img.shields.io/badge/node-%3E%3D20.0.0-16a34a?style=flat-square)](bridge/package.json)
[![Platforms](https://img.shields.io/badge/platform-Windows%20%7C%20WSL%20%7C%20Linux%20%7C%20macOS-2563eb?style=flat-square)](#installation--lifecycle-management)
[![Tests](https://img.shields.io/badge/tests-121%20passing-16a34a?style=flat-square)](#development-build--testing)

[简体中文](README.md) · **English**

</div>

---

## Table of Contents

- [Design Philosophy: Superagent + Dual-Family Subagents](#design-philosophy-superagent--dual-family-subagents)
- [Core Mechanisms & Four Foundational Pillars](#core-mechanisms--four-foundational-pillars)
- [Native Side-Pane Console (MCP App)](#native-side-pane-console-mcp-app)
- [Prerequisites](#prerequisites)
- [Installation & Lifecycle Management](#installation--lifecycle-management)
- [Usage Guide](#usage-guide)
- [Gemini Web Subagent (`gemini-web` MCP)](#gemini-web-subagent-gemini-web-mcp)
- [Gemini Gateway (Optional External Control Plane)](#gemini-gateway-optional-external-control-plane)
- [Architecture & Security Boundaries](#architecture--security-boundaries)
- [Development, Build & Testing](#development-build--testing)
- [Repository Layout](#repository-layout)
- [FAQ](#faq)

---

## Design Philosophy: Superagent + Dual-Family Subagents

If you subscribe to both **Gemini AI Pro (Antigravity)** and **ChatGPT Plus (`@openai/codex` CLI)**, single-model coding or manual terminal juggling usually hits two bottlenecks:
- **Rapid Master Context Bloat & Pro Quota Burn**: Multi-file backend edits, mechanical refactors, and iterative unit-test fixing swell the Master context and drain Pro quota.
- **Friction Driving Codex Separately**: Models such as `gpt-6.3-astra` excel at offline backend engineering and rigorous code reviews, yet tend to be overly defensive without structured contracts and force constant context-switching into separate terminals or desktop apps.

`codex-orchestrator` introduces a **standalone third operating mode (`/agy-orch`)** (with backward-compatible alias `/codex`) alongside native **Orchestrator** and **`/swarm`**, cleanly separating the **Superagent control layer** from a **heterogeneous Subagent execution layer**:

| Layer | Runtime & Model Selection | Primary Responsibilities | Quota Pool |
| :--- | :--- | :--- | :--- |
| **Superagent (Master)** | **Any single model** you choose in Antigravity's model picker (e.g., Gemini Neon, Claude Opus) | Clarification, architecture planning, disjoint write-set splitting, autonomous model routing, hotspot config files, diff review, and deterministic merging | Active AGY Master model quota |
| **AGY Native Subagents** | Built-in `invoke_subagent` / `define_subagent` (workhorse `flash` / Hydrogen; prefer `Neon` for high-tier, avoid `Carbon`) | Multi-directory read-only codebase research (`repo-researcher`), frontend UI/CSS/interactive components, general engineering, and browser/network/AGY native tasks | Gemini AI Pro quota |
| **Gemini Web Subagents** | `packages/gemini-web-worker` (`gemini-web` MCP driving `gemini.google.com` via `playwright-core` with persistent Chrome/Edge profile) | **Strictly read-only** deep-thinking, web/long-context research, and independent architecture/security review without leaving AGY (pauses on login/CAPTCHA for manual user action) | Gemini Web quota |
| **Codex Offline Subagents** | Official `@openai/codex` CLI (everyday workhorse latest `Astra` at `medium`, extreme tasks `Astra` at `high`/`xhigh`, secondary/quota-saving latest `Sol` at `medium`; `Terra`/`Luna` excluded) | Multi-file backend logic, algorithms, parsers, cross-file refactors, offline unit-test healing, and high-effort read-only cross-reviews (`codex_review`) | ChatGPT Plus quota |

- **Zero Idle Token Overhead**: Ships **no global `rules/AGENTS.md`**. Regular chats, native Orchestrator, and active `/swarm` sessions pay **0 rule tokens** and stay physically isolated by lifecycle hooks.
- **First-Class Slash Ergonomics**: `/agy-orch`, `/agy-orch-off`, and `/agy-orch-config` are registered native AGY slash skills (highlighted with `/` autocomplete; `/codex` and `/codex-off` remain backward-compatible aliases in `session-gate.mjs`), and leading multi-slash chains (such as `/grill-me /agy-orch ...` or `/plan /agy-orch-off`) are supported seamlessly; `/agy-orch-config` works anytime in both IDE and `agy-cli` without unlocking `/agy-orch`, syncing globally via `$PLUGIN_DATA/config.json`.

---

## Core Mechanisms & Four Foundational Pillars

### 1. Superagent Autonomous Model Routing & Dual-Subscription Quota Awareness

- **3-Way Autonomous Routing Profile (`Balanced` / `Quality` / `Saver`)**: No rigid percentage fallback thresholds or manual model-pinning dropdowns—pick your preference in the side-pane `ROUTING` section, and the Superagent inspects `codex_manage(action="status")` (`models.latestAstra`, `models.latestSol`, `models.available`, and live 5h/7d quotas across both subscriptions) to pick the best model and effort per task:
  - **`Balanced` (Default)**: Everyday balance—prefers latest `Astra` (`medium` effort) and Hydrogen `flash`, escalating `Astra` to `high`/`xhigh` for extreme tasks, switching to latest `Sol` (`medium`) when Codex quota tightens, and reserving `Neon` for genuinely difficult AGY tasks.
  - **`Quality`**: Favors higher reasoning depth (`Astra` at `high` / `xhigh` for complex or extreme tasks, `medium` for routine tasks) and proactive escalation to `Neon` when quota allows.
  - **`Saver`**: Maximizes quota conservation (uses latest `Sol` at `medium` as the secondary/quota-saving Codex option, AGY on `flash` / `flash_lite`, avoiding high-burn `Astra` `high`/`xhigh` and `Carbon`) while honoring the effort floor.
- **Model Family Doctrine & Effort Floor**:
  - **Codex Family**: Latest `Astra` (e.g., `gpt-6.3-astra` at `medium` effort) is the primary everyday workhorse, escalating to `high`/`xhigh` (or `max` when quota allows) for the most extreme tasks (multi-round unfixed stubborn bugs, top-level critical architecture debates, highest-risk security reviews). Latest `Sol` (`medium`) serves as the secondary/quota-saving option (e.g., `Saver` profile or tight Codex quota). `Terra` / `Luna` are excluded from normal routing.
  - **AGY Family**: Latest `flash` (currently Hydrogen High Thinking) is the most general-purpose engineering and research model (more general than `Neon`); among Pro/high-tier models, prefer `Neon` and **avoid `Carbon`** (unacceptable quota burn) unless explicitly requested by the user.
  - **Hard Effort Floor (`>= medium`)**: Subagent reasoning `effort` is ALWAYS at least **`medium`** (never `low` or `none`).
  - **Routing Transparency (`routingReason`)**: Every Codex dispatch carries a concise `routingReason` (`<= 120` chars) rendered inside `ACTIVE` cards and `RECENT` tooltips.
- **Pure Objective Dual-Pool Quota Bars**: The `QUOTA` section renders **Codex official 5h / 7d remaining %** and **live AGY Gemini 5h / 7d remaining %** (read safely via read-only `agy usage` CLI with 60s caching and background refresh) with objective warning (`<= 25%`) and critical (`<= 10%`) thresholds—zero hard-coded fallback drawers.

### 2. Per-Conversation Thread Isolation & High Cache Hit Rates

- **Scoped by AGY Conversation**: Codex threads are keyed by **`workspaceHash + conversationId + scopeKey`**.
  - **Starting a new AGY conversation** automatically starts clean Codex threads with zero cross-conversation contamination.
  - **Within the same AGY conversation**, related follow-ups on the same `scopeKey` reuse the warm Codex thread—routinely achieving **95%+** prompt cache hit rates—with lossless automatic rotation at 6 turns, 30 min idle, or model switches (carrying a `<= 10`-line handoff card).
- **Targeted Side-Pane Reset**: Hovering a row in `Threads` shows its originating `conversationId` and model; clicking `Reset` clears only that conversation's scoped thread.

### 3. Structured Minimal Memory Sharing (Zero Context Bloat)

Multi-agent collaboration never dumps full chat transcripts into subagents or raw terminal logs back into the Superagent:
- **Downstream (11-Field Closed-World Task Contract)**: Passes only the objective, file paths, line ranges, frozen explicit interface types, non-goals, and offline verification command—never bloated full-file pastes.
- **Upstream (`<= 3,500`-Char Unified Receipt)**: Every worker returns a strictly bounded structured receipt (status, changed files, diff stat, verification outcome, blockers, and escalation signal).
- **Local Artifact Offloading**: Full raw Codex event logs (`.log`), unified diffs (`.diff`), and generated **human-readable Markdown run reports (`.md`)** offload to `$PLUGIN_DATA/runs/`, inspected on demand only when debugging failures or auditing critical lines.

### 4. Three-Layer Anti-Conflict Safeguard for Concurrent Edits

1. **Disjoint Write-Set Invariant**: Before any parallel dispatch, every pair of active writers must satisfy $\text{WriteSet}(W_i) \cap \text{WriteSet}(W_j) = \emptyset$. Hotspot boundary files (`package.json`, `tsconfig.json`, shared types/routers) are frozen and edited exclusively by the Superagent before parallel fan-out.
2. **Physical Workspace Isolation**:
   - Concurrent or high-risk Codex jobs execute in isolated **`git worktree`** sandboxes (carrying uncommitted dirty baselines via non-mutating `git stash create` and auto-linking `node_modules`; non-git workspaces automatically fall back to SHA-256 baseline file-snapshot diffing).
   - Native AGY writers edit disjoint directories in `inherit` (with instant live workspace preview) or switch to `share` / `branch` workspaces whenever directory/build overlap is possible.
3. **Review-Before-Merge & Conflict Preservation**: After reviewing receipts and diffs, the Superagent merges deterministically (backend/core contracts first, integration check, then frontend/glue) via `codex_manage(action="merge_worktree")` using `git apply --3way`. Any merge conflict leaves the main workspace untouched and preserves the worktree for inspection.

---

## Native Side-Pane Console (MCP App)

Open Antigravity's right side-pane **`+` / Plugins -> `codex-orchestrator`** to launch the zero-port native console (self-contained SEP-1865 single-file HTML, strictly `< 200KB`, `default-src 'none'` CSP, zero external requests, zero browser storage, live light/dark host theming):

- **One-Click Official Auth**: `Sign in with ChatGPT` via official `@openai/codex` OAuth2 PKCE (with automatic Device Code fallback on headless machines).
- **Autonomous Routing Switcher & Live Model Catalog**: The `ROUTING` section provides a 3-way segmented radio group (`Balanced` / `Quality` / `Saver`) with an `Autonomous` badge (full click and arrow-key support, persisted immediately), paired with a compact read-only catalog strip showing discovered latest `Astra` (e.g., `Astra 6.3`), latest `Sol` (e.g., `Sol 6.2`), and total available model count (e.g., `+7` with full tooltip).
- **Pure Objective Dual-Pool Quota Bars**: Displays `Codex 5h / 7d` and `AGY 5h / 7d` remaining % bars side by side (`<= 25%` warn, `<= 10%` crit; hover for reset countdowns and Claude/GPT remaining %).
- **Live Active Worker Monitor & `routingReason` Transparency**: Expandable `ACTIVE` job cards display `[AGY]` / `[CODEX]` family badges, `model · effort`, inline `routingReason`, task `objective`, live token/cache counters, streaming `THINKING` summaries, scrollable `STEPS` timeline, live `OUTPUT` preview, and running `Log` access with 1.5s adaptive polling (0s when idle) — alongside a 7-day cache sparkline, conversation-scoped `Threads` reset, clickable `RECENT` `.md` reports (with `routingReason` tooltips) & `fileView` `[Diff]` panes, and a collapsible lifecycle drawer.

---

## Prerequisites

| Requirement | Version / Details | Notes |
| :--- | :--- | :--- |
| **Node.js** | `>= 20.0.0` | Runs the pure-ESM, zero-port Stdio MCP bridge and lifecycle manager |
| **Git** | `>= 2.30` | Powers `git stash create` snapshots and `git worktree` + `git apply --3way` merges (non-git directories fall back to file-hash snapshots automatically) |
| **Official Codex CLI** | `@openai/codex` | Install via `npm i -g @openai/codex` (verified on `0.174.0`) |
| **Antigravity** | Plugin / Hooks / MCP App support | Start `/agy-orch` (or `/codex` alias) in a single-model conversation; local `agy` CLI enables live read-only `agy usage` AGY quota bars |
| **Chrome / Edge (Optional)** | Installed Chromium browser | Required only when using the reverse `gemini-web` MCP (`playwright-core` persistent profile driving `gemini.google.com`) |

---

## Installation & Lifecycle Management

### 1. Clone and Launch the Interactive Manager (Recommended)

```bash
git clone https://github.com/TfiyuenLau/agy-codex-orchestrator-plugin.git
cd agy-codex-orchestrator-plugin
npm run plugin
```

Platform convenience wrappers are also included:
- **Windows (PowerShell)**: `.\scripts\install.ps1`
- **macOS / Linux / WSL**: `./scripts/install.sh`

The interactive menu inspects your local environment (Node, Git, Codex CLI auth, UI bundle freshness, and AGY mount status) and guides you through installing, updating, switching mount modes, running diagnostics, or uninstalling.

### 2. Direct CLI Commands

The default install registers `agy-orch` and its compatibility alias `codex-orch`. From the repo root you can also run `npm run agy-orch -- <command>`.

```bash
agy-orch config --get --json
agy-orch config --profile balanced
agy-orch config --gateway-threshold 30 --agy-account work
agy-orch watch --once --no-quota
agy-orch wait <jobId>
agy-orch web login
agy-orch web sessions
agy-orch web mcp
agy-orch gateway --help
agy-orch plugin status
agy-orch agy-mcp
```

`config` reads `$PLUGIN_DATA/config.json` and the Gateway state, switching the autonomous `routingProfile` via `--profile balanced|quality|saver` or the interactive menu. Use `--gateway-threshold` to set the approval threshold (0–100) for the selected AGY account (default `default`). `watch` shows the Gateway project count, pending approval task IDs, and pending worktree task IDs below IDE activity (supports `--json`). Both commands accept `--data-dir` and `--gateway-data-dir`. Gateway state defaults to `~/.gemini-codex-gateway`.

`wait <jobId>` provides event-driven completion blocking so the Master can run `agy-orch wait <jobId>` via `run_command(WaitMsBeforeAsync=5000, NotificationTimeoutSeconds=180)` right after `codex_dispatch` or `gemini_web_dispatch` with **0 polling turns**. `web` (`login` | `sessions` | `mcp`) manages persistent `gemini.google.com` browser login, session inspection, and the `gemini-web` Stdio MCP server. `plugin` handles install, update, uninstall, status, and doctor. `agy-mcp` starts the AGY worker Stdio server for Codex CLI or another MCP host. `gateway` manages the optional external control plane (repo registration, pairing, local approvals, and isolated worktree review `worktrees` / `diff` / `merge` / `discard`). See the [Gemini Gateway guide](gemini-gateway/README.md).

| Command | Equivalent | What It Does |
| :--- | :--- | :--- |
| `npm run plugin` | `node scripts/manage.mjs` | Opens the interactive TUI lifecycle menu |
| `npm run plugin:install` | `node scripts/manage.mjs install` | Rebuilds UI if stale, stages clean runtime files to `~/.gemini/config/plugins/codex-orchestrator/`, installs production dependencies, validates via `agy plugin validate --strict`, and refreshes the live AGY MCP server |
| `npm run plugin:update` | `node scripts/manage.mjs update` | **Fast incremental sync**: copies only modified runtime files, prunes stale files, rebuilds UI when `bridge/ui/src/` changed, skips `npm ci` when `bridge/package-lock.json` hash matches, and refreshes AGY MCP |
| `npm run plugin:status` | `node scripts/manage.mjs status` | Prints mount mode (`copy` / `dev-link`), version, paths, and whether the source repo has unsynced edits (`--json` supported) |
| `npm run plugin:doctor` | `node scripts/manage.mjs doctor` | Checks Node / npm / Git / Codex CLI auth / runtime files / zero `rules/AGENTS.md` invariant / `agy plugin validate --strict` |
| `npm run plugin:uninstall` | `node scripts/manage.mjs uninstall` | Removes the plugin mount while **preserving** `$PLUGIN_DATA` (configs, threads, logs, metrics) by default; pass `--purge-data` to delete plugin data too |
| `npm run plugin:config` | `node bridge/cli.mjs config` | Reads or updates shared plugin config |
| `npm run plugin:watch` | `node bridge/cli.mjs watch` | Monitors IDE and `agy-cli` jobs |

### 3. Mount Modes: Copy vs. Dev-Link

- **Copy Mode (`--mode=copy`, Default — Recommended)**: Stages strictly runtime files into `~/.gemini/config/plugins/codex-orchestrator/` (Windows: `%USERPROFILE%\.gemini\config\plugins\codex-orchestrator\`), ensuring consistent discovery across all OSes (avoiding Windows junction scanner skips).
- **Dev-Link Mode (`--mode=dev-link`, Zero-Copy Local Dev)**: `node scripts/manage.mjs install --mode=dev-link` non-destructively registers this repository in `~/.gemini/config/plugins.json` and automatically removes any prior copy mount to prevent duplicate plugin collisions.

---

## Usage Guide

### 1. Sign In & Select Routing Profile
1. Open Antigravity's right side-pane **`+` / Plugins -> `codex-orchestrator`**.
2. If the status bar shows `Auth Required`, click **`Sign in with ChatGPT`** to complete official OAuth2 PKCE (or Device Code on headless hosts; terminal `codex login` works too).
3. In the `ROUTING` panel, choose your autonomous routing profile (**`Balanced`** default, **`Quality`**, or **`Saver`**) and check the read-only catalog strip showing discovered latest `Astra` / `Sol` models. No manual model pinning or fallback thresholds are needed—the Superagent dynamically selects models and `effort >= medium` per task from live dual-pool telemetry.

### 2. Activate or Disable `/agy-orch` in a Single-Model Conversation
1. Open a **single-model** conversation and choose your Superagent Master model in Antigravity (never inside native Orchestrator or an active `/swarm`).
2. Start with `/agy-orch` (backward-compatible alias `/codex` and leading multi-slash chains such as `/grill-me /agy-orch ...` or `/plan /agy-orch ...` also work):
   ```text
   /agy-orch Implement an incremental sync queue with offline unit tests in src/queue/ and a status view in src/ui/
   ```
3. Follow-up turns in the same conversation stay unlocked automatically without repeating `/agy-orch`.
4. Send **`/agy-orch-off`** (registered native slash skill with `/` autocomplete; backward-compatible alias `/codex-off` also works) anytime to immediately re-engage the physical `codex_*` lock.

### 3. Using & Monitoring in `agy-cli` (Terminal)
`agy-cli` runs `/agy-orch`, `/agy-orch-off`, `/agy-orch-config` (plus `/codex` and `/codex-off` aliases), all 5 lifecycle hooks, and the MCP bridge natively with dual-entry configuration and dual-track visibility:
- **Global Config Anytime**: Run `/agy-orch-config` right inside `agy-cli` chat (no `/agy-orch` unlock required, e.g. `/agy-orch-config profile=quality`) or run zero-token **`agy-orch config --profile saver`** from any project terminal. Changes write atomically to `$PLUGIN_DATA/config.json` and sync immediately with Antigravity IDE.
- **Dual-Track Live Visibility**: Chat receives 0-token rich Markdown progress cards (`objective`, `THINKING` summary, recent `STEPS`, and live tokens) automatically, while a split terminal running **`agy-orch watch`** streams a 1s live ANSI monitor (`q` quit, `r` refresh quota, `c` config).

### 4. Automatic Task Routing & Event-Driven Waiting

| Task Type | Assigned Owner | Isolation & Verification |
| :--- | :--- | :--- |
| Clarification, planning, single-file `< 40 LOC` edits, hotspot configs, package installs, git commits | **Superagent Master (Direct)** | Main workspace directly |
| Multi-directory read-only codebase exploration & call-graph tracing | **AGY Native Researcher** (`repo-researcher`, Hydrogen `flash` / `flash_lite`) | `inherit` read-only contract, reactive wakeup |
| Read-only deep thinking, web/long-context research, or second-opinion review (Gemini Web quota) | **Gemini Web Subagent** (`gemini_web_dispatch` via `gemini-web` MCP) | Read-only persistent browser profile, `[AGY #001] <requirementTitle>` reused per `scopeKey` |
| Frontend UI, CSS/theming, interactive components, general engineering & browser/network tasks | **AGY Native Writer** (`define_subagent`, primary `flash`, prefer `Neon` for high-tier, avoid `Carbon`) | Disjoint `targetFiles`, live preview or `share`/`branch` isolation |
| Multi-file backend logic, algorithms, refactors, offline test healing | **Codex Offline Worker** (latest `Astra` at `medium` default, or latest `Sol` at `medium` when saving quota; `effort >= medium`, with `routingReason`) | Isolated `git worktree` + `git apply --3way` after Master review |
| Extreme tasks (multi-round unfixed bugs, critical architecture debates, highest-risk security reviews) | **Codex Worker / Read-Only Review** (latest `Astra` escalated to `high`/`xhigh`; fallback to `Sol` at `high`/`xhigh` if quota constrained) | `read-only` sandbox (1–2 rounds) or isolated `git worktree` |

**Event-Driven Subagent Waiting (Zero Polling Turns)**:
- After calling `codex_dispatch` or `gemini_web_dispatch` (and launching any parallel Master/native work), Master executes **`agy-orch wait <jobId>`** via `run_command(WaitMsBeforeAsync=5000, NotificationTimeoutSeconds=180)`.
- Completion wakes Master immediately with **0 polling turns**.
- If the job is still running after 180s, Master checks progress and falls back to `codex_collect(waitSec=45)` or `gemini_web_collect(waitSec=45)` (`waitSec` defaults to `45`s, with max raised to `90`s).

---

## Gemini Web Subagent (`gemini-web` MCP)

Powered by `packages/gemini-web-worker` (registered as `gemini-web` in `mcp_config.json`), the reverse Gemini Web subagent lets the AGY Superagent dispatch **strictly read-only** deep-thinking, research, and cross-review tasks directly to `gemini.google.com` without leaving Antigravity—consuming **Gemini Web quota**:

- **Persistent Browser Profile & Manual Checkpoint**: Uses `playwright-core` reusing your installed Chrome/Edge with a persistent profile directory. Authenticate once via `gemini_web_login` or `agy-orch web login`; if a login wall or CAPTCHA appears, the worker pauses cleanly for manual user action.
- **Auto-Named Session Reuse**: Conversations on `gemini.google.com` are auto-named **`[AGY #001] <requirementTitle>`** and reused per `scopeKey`.
- **MCP Tools**: `gemini_web_login`, `gemini_web_dispatch`, `gemini_web_collect` (default `waitSec=45`, max `90`s), `gemini_web_sessions`.
- **CLI Commands**: `agy-orch web login`, `agy-orch web sessions`, `agy-orch web mcp`.

---

## Gemini Gateway (Optional External Control Plane)

Connect **Gemini Apps (custom Gems)** safely to local Git repositories over Streamable HTTP MCP with OAuth2 PKCE—supporting secret-safe codebase discovery, dynamic dual-pool routing, and an isolated `git worktree` write/verify loop (see [Gemini Gateway guide](gemini-gateway/README.md) for deployment/packaging details and [`gemini-gateway/GEM_PROMPT.md`](gemini-gateway/GEM_PROMPT.md) for ready-to-paste Gem instructions).

1. **Serve, Pair & Register Repository Scope**:
   - Run `agy-orch gateway serve --tunnel cloudflared` (or `--public-url <origin>`) to start the local gateway and print a 10-minute one-time pairing code (rotate anytime via `agy-orch gateway pair`), then verify with `gateway_ping` in Gemini Apps.
   - Register a **repo-wide dynamic scope** following the Git index with `agy-orch gateway project <id> <git-root>` (or pass explicit files/globs and maintain them with `project add|remove`, `project show <id>`, and `projects`).
   - From Gemini, call `project_context` and read-only `project_tree` (up to 200 entries by default, 500 max, with optional `prefix`) to list tracked relative paths and byte sizes while automatically excluding `.env`, `.git`, `.gemini`, `.codex`, `.agents`, `.aws`, `.ssh`, `.npmrc`, `AGENTS.md`, credentials/secrets, and `.pem`/`.key`/`.p12`/`.pfx` files.
2. **Dynamic Dual-Pool `worker: "auto"` Routing & Local AGY Approval**:
   - `quota_status` reports live Codex (5h/7d and cooldown state) and AGY Gemini (5h/7d and approval threshold) windows.
   - `submit_task` defaults to `worker: "auto"` (or accepts explicit `codex` / `agy`), comparing the weaker of each pool's 5h and 7d remaining percentages to route to the healthier worker; Codex wins ties or incomplete telemetry, while an eligible AGY pool takes over when Codex is in cooldown.
   - When `agy` is selected and either AGY window is missing or `<= threshold` (default `25%`, configurable via `agy-orch gateway threshold` or `agy-orch config --gateway-threshold`), the task enters `awaiting_approval` until approved locally via `agy-orch gateway pending` and `agy-orch gateway approve <TASK_ID>`.
3. **Isolated `git worktree` Write Loop, Offline Verification & Cross-Worker Resume**:
   - `submit_task` supports `mode: "read"` (1–12 tracked UTF-8 files, `<= 32,768` bytes each and `<= 64,000` bytes combined) and `mode: "write"` (1–24 project-relative targets including new files, edited directly inside an isolated `git worktree`).
   - Write tasks accept an optional `verifyCommand`, checked against a per-project offline allowlist (defaults: `npm test`, `npm run test`, `node --test`, `pytest`, `cargo test`, `go test`, `npx tsc --noEmit`, `pnpm test`, `yarn test`; customize via `agy-orch gateway project allow-cmd <id> <prefix>...`) and executed shell-free (`shell: false`) with offline tooling env vars and a 60-second timeout.
   - For multi-round revisions, submit a follow-up write task with `resumeTaskId` inside the same worktree (switching between `codex` and `agy` across rounds is supported; `targetFiles: []` reuses the prior round's targets), and poll progress via `gateway_task_status` (alias `task_status`).
4. **Local Review, Merge & Live Visibility**:
   - `agy-orch gateway worktrees` (and `agy-orch watch`) display pending-review worktree task IDs, changed files, and verification status.
   - Review locally with `agy-orch gateway diff <TASK_ID>`, apply with `agy-orch gateway merge <TASK_ID>` (conflicts preserve the worktree), or discard with `agy-orch gateway discard <TASK_ID>`.

---

## Architecture & Security Boundaries

```mermaid
flowchart TB
    U["User (/agy-orch · /agy-orch-off · codex-orchestrator aux_pane · Optional Gemini Apps Gem)"]

    subgraph CTRL["Antigravity Control Plane (Superagent Single Model)"]
        M["Superagent Master\nPlan / Disjoint Write-Sets / Quota-Aware Routing / Event-Driven Wait / Review & Merge"]
        SK["skills/agy-orch & skills/agy-orch-off & skills/agy-orch-config\nLoaded on demand (0 idle rules/AGENTS.md; /codex aliases kept)"]
        HG["Lifecycle Hooks (hooks.json)\nPreInvocation · PreToolUse · PostToolUse · PostInvocation · Stop"]
        M -.-> SK
        M -.-> HG
    end

    subgraph GEM["AGY Native Subagent Family (Gemini AI Pro Quota)"]
        G_RES["repo-researcher (Read-only · Flash)"]
        G_UI["Frontend / UI / General Writer (define_subagent · Disjoint Write-Set)"]
    end

    subgraph GWEB["Gemini Web Subagent MCP (packages/gemini-web-worker · Gemini Web Quota)"]
        GW_MCP["gemini-web MCP\ngemini_web_login/dispatch/collect/sessions\nplaywright-core Chrome/Edge · Read-only Deep Think"]
    end

    subgraph CORE["Shared Core & Unified Control Layer (packages/)"]
        PC["packages/core\nPlatform Paths · Atomic State Store · agy usage Parser"]
        PW["packages/agy-worker\nAGY Driver · Stdio MCP (agy-mcp: agy_quota / agy_review)"]
        PCLI["packages/cli (agy-orch / codex-orch)\nconfig · watch · wait · web · gateway · plugin · agy-mcp"]
        PC --> PW
        PC --> PCLI
    end

    subgraph GW["Gemini Gateway (gemini-gateway/ · Optional External Control Plane)"]
        GWS["server.mjs & cli.mjs\nOAuth2 PKCE · Streamable HTTP MCP · worktrees/diff/merge/discard"]
        GWT["tasks.mjs & store.mjs & workers.mjs\nSecret-Safe project_tree · auto Routing · Worktree Write & Offline verifyCommand"]
        GWS --> GWT
    end

    subgraph BRIDGE["Cross-Platform Zero-Port Stdio MCP Proxy (bridge/)"]
        MCP["server.mjs\n5 Model Tools + codex_ui_open + 4 App-Only Tools + read-only agy usage"]
        ST["state-store.mjs\nPer-conversation threads · atomic JSON · routingProfile · metrics.jsonl"]
        GP["guard-policy.mjs\nFrozen anti-defensive prefix · 1x no_op nudge · 2-round stop-loss"]
        WT["worktree-manager.mjs\ngit stash create · isolated worktree · non-git snapshot · 3-way merge"]
        SUM["summarizer.mjs\n.log/.diff/.md offload · <=3.5KB receipt · <=240B heartbeat"]
        DRV["driver/ (app-server primary · exec --json fallback)\nStrict offline workspace-write / read-only"]
        MCP --> ST
        MCP --> GP --> WT --> DRV --> SUM
    end

    UI["Native MCP App Side Pane (aux_pane · ui://codex/console.html)\nROUTING Switcher + Catalog · Objective Quota Bars · Shimmer · routingReason · .md Reports"]

    U <--> M
    U <-->|"Optional HTTPS MCP + OAuth2 PKCE"| GWS
    M <-->|"invoke_subagent / send_message"| GEM
    M <-->|"Stdio MCP (agy-orch wait 180s / collect<=90s)"| GW_MCP
    M <-->|"Stdio MCP (agy-orch wait 180s / collect<=90s)"| MCP
    GWT -->|"Codex Stdio MCP"| MCP
    GWT -->|"Worktree / AGY Driver"| PW
    GWT -->|"git worktree"| WT
    MCP --> PC
    U <-->|"0 Master tokens"| UI
    UI <-->|"postMessage -> app_*"| MCP
    UI -.->|"toggle-aux-pane (fileView)"| U
```

### Security & Compliance Invariants
1. **Official Auth Only**: Uses official `@openai/codex` CLI and `codex login` (OAuth2 PKCE / Device Code). Never reads `auth.json`, scrapes web cookies, or routes through third-party proxies; AGY quota uses read-only `agy usage` only.
2. **Strict Offline Sandbox**: Enforces `sandbox: workspace-write`, `network_access: false`, and `approval_policy: never` (no network calls, no package installs, no `git commit/push`). Missing dependencies return a single-line `BLOCKER:` for the Superagent to resolve with user consent.
3. **Hard 1-Hop Isolation**: `pre-guard.mjs` binds `codex_*` execution strictly to the unlocked Master `conversationId`, physically blocking nested `codex_*` calls from any AGY subagent.
4. **Gemini Gateway Least-Privilege & Local Merge Gate**: `project_tree` filters sensitive paths without reading contents, task results strip local paths and quoted source blocks, `verifyCommand` runs shell-free against an offline allowlist, and all edits stay isolated in `git worktree` until locally reviewed via `diff` / `merge` / `discard`.

---

## Development, Build & Testing

Run from the repository root:

```bash
npm run build:ui        # Rebuild single-file bridge/ui/dist/console.html (<200KB) via esbuild
npm test                # Run bridge tests (103 tests, including unified CLI & AGY worker)
npm run gateway:test    # Run Gemini Gateway tests (18 tests)
npm run test:all        # Run the full suite across bridge and Gateway (121 passing)
npm run plugin:doctor   # Run strict plugin validation & environment diagnostics
```

### Automated Test Suites (`bridge/test/` — 103 tests)

| Suite | Coverage |
| :--- | :--- |
| [`core.test.mjs`](bridge/test/core.test.mjs) | Cross-platform path boundaries, Windows junction/symlink linking, atomic `$PLUGIN_DATA` store isolation, `codexFallbackEffort: "high"` policy normalization, per-`conversationId` thread isolation, `agy usage` TSV parsing, frozen prefix invariance, 1x `no_op_refusal` nudge & 2-round escalation, and `<=3500`-char receipts + readable `.md` reports |
| [`worktree.test.mjs`](bridge/test/worktree.test.mjs) | Real git repo `git stash create` baselines, isolated worktrees with dirty carry-over & `node_modules` linking, untracked diffs, `git apply --3way` clean merge & conflict preservation, plus non-git SHA-256 baseline snapshot diffing |
| [`driver.test.mjs`](bridge/test/driver.test.mjs) | Mocked `AppServerDriver` NDJSON flows (`model/list`, multi-turn token deltas, `rate_limits`, live activity, `turn/interrupt`, 429 propagation), `ExecJsonDriver` fallback, `DriverManager` downgrade, and live read-only `codex app-server` handshake smoke check |
| [`hooks.test.mjs`](bridge/test/hooks.test.mjs) | Subprocess tests for all 5 lifecycle hooks: fast-path `{}` exit, Orchestrator & active `/swarm` exclusion, concluded-swarm & prose-mention resilience, leading multi-slash chains (`/grill-me /agy-orch`, `/plan /agy-orch-off`, plus `/codex` & `/codex-off` aliases), same-turn deduplication, cross-`conversationId` subagent denial, and `Stop` active-job gating |
| [`mcp-server.test.mjs`](bridge/test/mcp-server.test.mjs) | Real Stdio JSON-RPC client verification: stdout purity, exact 10 registered tools (`codex-orchestrator` `aux_pane` entrypoint + 4 `visibility: ["app"]` tools), `ui://codex/console.html` serving, default high-effort fallback & custom quota routing, per-`conversationId` thread isolation, and full dispatch/collect/merge flows |
| [`manage.test.mjs`](bridge/test/manage.test.mjs) | Lifecycle manager tests: clean runtime `copy` staging, fast incremental `update` skipping `npm ci` on matching lock hash, stale file pruning, safe `uninstall` (preserve vs `--purge-data`), non-destructive `dev-link` `plugins.json`, and `agy plugin validate --strict` (0 findings) |
| [`ui-and-plugin.test.mjs`](bridge/test/ui-and-plugin.test.mjs) | Single-file UI bundle size (`<200KB`), `default-src 'none'` CSP check, zero emojis, zero `sidecar://`, zero browser storage, SEP-1865 tokens, `#routing-profile-group` / `#model-catalog-strip` / `.job-routing-reason` / `app_set_preferences` runtime checks, `assets/logo.svg`, `skills/agy-orch` / `agy-orch-off` / `agy-orch-config` frontmatter validation, absence of `rules/AGENTS.md`, and zero `console.log` invariant |
| [`agy-subagents.test.mjs`](bridge/test/agy-subagents.test.mjs) | Dynamic model name formatting, role prefix tagging, transcript telemetry parsing, readable subagent reports, and idempotent metric syncing |
| [`agy-worker.test.mjs`](bridge/test/agy-worker.test.mjs) | `packages/core` shim export parity with `bridge/*`, `packages/agy-worker` dual-window quota reading and sandboxed `stream-json` review, plus `agy_quota` / `agy_review` Stdio MCP server |
| [`cli.test.mjs`](bridge/test/cli.test.mjs) | `bridge/cli.mjs` data-dir resolution, atomic `config.json` writes, watch rendering, and interactive controls |
| [`unified-cli.test.mjs`](bridge/test/unified-cli.test.mjs) | Unified config, Gateway approval & pending worktree monitoring, command delegation, and AGY MCP Stdio |

### Gemini Gateway Test Suite (`gemini-gateway/test/` — 18 tests)

| Suite | Coverage |
| :--- | :--- |
| [`gateway.test.mjs`](gemini-gateway/test/gateway.test.mjs) | OAuth2 PKCE & 14-day sliding grant rotation/replay revocation, repo-wide dynamic `project_tree` secret filtering & opened-handle/junction verification, `worker: "auto"` dual-pool routing & threshold/exhaustion approval, isolated `git worktree` write loop + offline allowlisted `verifyCommand` + cross-worker `resumeTaskId` + `diff`/`merge`/`discard`, PID lock recovery, and `cloudflared` Quick Tunnel |

---

## Repository Layout

`packages/core` and `packages/agy-worker` provide the shared platform, atomic state, quota, and AGY execution modules used across `bridge`, `gemini-gateway`, and the `agy-orch` unified CLI.

```text
codex-orchestrator/
├── package.json                       # Root build, test & plugin lifecycle scripts
├── plugin.json                        # AGY plugin manifest (with logo: assets/logo.svg)
├── assets/logo.svg                    # Theme-adaptive square plugin emblem
├── mcp_config.json                    # Stdio MCP server config (${PLUGIN_ROOT} / ${PLUGIN_DATA})
├── hooks.json                         # 5 lifecycle hook bindings
├── scripts/
│   ├── manage.mjs                     # Cross-platform zero-dep TUI & CLI lifecycle manager
│   ├── install.ps1 / install.sh       # PowerShell / POSIX wrappers
├── skills/
│   ├── agy-orch/SKILL.md              # On-demand /agy-orch orchestration SOP (zero rules/)
│   ├── agy-orch-off/SKILL.md          # Native /agy-orch-off disable skill (/ autocomplete)
│   └── agy-orch-config/SKILL.md       # Native /agy-orch-config routing profile & live catalog skill (IDE & agy-cli)
├── agents/                            # Static AGY subagent templates (repo-researcher / frontend-ui)
├── bridge/                            # Antigravity /agy-orch MCP, drivers, hooks & sidebar
├── gemini-gateway/                    # Optional external control plane: Gemini Apps MCP Gateway (Stage-2 read/write · GEM_PROMPT.md)
└── packages/
    ├── core/                          # Shared platform, atomic state & quota code
    ├── agy-worker/                    # AGY worker & Stdio MCP server (agy-mcp)
    ├── gemini-web-worker/             # Reverse Gemini Web read-only subagent MCP server (gemini-web · playwright-core)
    └── cli/                           # Unified agy-orch / codex-orch CLI (wait / web / config / watch / gateway)
```

---

## FAQ

- **Why were manual model dropdowns and the `QUOTA -> Policy` fallback drawer removed?**
  Static percentage thresholds and pinned single models rarely match task complexity. Now the Superagent reads live `codex_manage(action="status")` telemetry (`latestAstra`, `latestSol`, `available`, and dual-pool 5h/7d quotas) alongside your `ROUTING` profile (**`Balanced` / `Quality` / `Saver`**), dynamically picks the best model and `effort >= medium` per task, and surfaces `routingReason` directly in the side pane and receipts.
- **Why is `Astra` (`medium`) the everyday default while `Astra` `high`/`xhigh` and `Carbon` remain restricted?**
  Latest `Astra` (e.g., `gpt-6.3-astra`) at `medium` effort serves as the primary everyday Codex workhorse, while `Astra` at `high`/`xhigh` burns quota rapidly and is reserved for extreme tasks (multi-round unfixed stubborn bugs, top-level critical architecture debates, highest-risk security reviews). Latest `Sol` (`medium`) acts as the secondary/quota-saving option for `Saver` mode or tight Codex quota. On the AGY side, Hydrogen `flash` is the general-purpose workhorse and `Neon` is preferred over `Carbon` unless the user explicitly asks for `Carbon`.
- **When I start a new Antigravity conversation, will Codex reuse stale memory from a previous chat?**
  No. Codex threads are physically isolated by `workspaceHash + conversationId + scopeKey`. A new AGY conversation always starts clean Codex threads, while follow-ups inside the same conversation reuse warm threads for high prompt cache hit rates.
- **Can I activate `/agy-orch` in a conversation that previously ran `/swarm`?**
  Yes. `session-gate.mjs` checks authoritative `.system_generated/swarm/members.json` and `board.jsonl` state: once all task workers are terminated or the coordinator has posted `[done]`, `/agy-orch` (or backward-compatible alias `/codex`) unlocks cleanly while reminding the model not to call swarm tools. Active/working swarms remain blocked.
- **How do I sync edits after modifying or pulling the repository?**
  Run `npm run plugin:update` for a fast incremental sync and automatic AGY MCP refresh (or restart `codex-orchestrator_bridge` in Antigravity's MCP Servers settings if running outside an AGY terminal).
- **Why does `uninstall` preserve `$PLUGIN_DATA` by default?**
  `$PLUGIN_DATA` stores your routing profile preference (`config.json`), run artifacts (`runs/*.log` / `.diff` / `.md`), and metrics (`metrics.jsonl`). Keeping it preserves history across reinstalls and upgrades; pass `--purge-data` when you want a complete wipe.
