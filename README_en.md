<div align="center">

<img src="assets/logo.svg" alt="codex-orchestrator logo" width="84" height="84" />

# codex-orchestrator

**Standalone `/codex` Heterogeneous 1-Hop Orchestration Mode for Antigravity**

Coordinate a single **Antigravity Superagent** with both **native AGY subagents (Gemini family)** and **offline Codex CLI workers (OpenAI Codex family)** — quota-aware, conversation-isolated, zero always-on rules, zero HTTP ports.

[![Version](https://img.shields.io/badge/version-1.4.0-111827?style=flat-square)](plugin.json)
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
- [Gemini Gateway (Remote Controlled Read/Write)](#gemini-gateway-remote-controlled-readwrite)
- [Architecture & Security Boundaries](#architecture--security-boundaries)
- [Development, Build & Testing](#development-build--testing)
- [Repository Layout](#repository-layout)
- [FAQ](#faq)

---

## Design Philosophy: Superagent + Dual-Family Subagents

If you subscribe to both **Gemini AI Pro (Antigravity)** and **ChatGPT Plus (`@openai/codex` CLI)**, single-model coding or manual terminal juggling usually hits two bottlenecks:
- **Rapid Master Context Bloat & Pro Quota Burn**: Multi-file backend edits, mechanical refactors, and iterative unit-test fixing swell the Master context and drain Pro quota.
- **Friction Driving Codex Separately**: Models such as `gpt-6.2-sol` excel at offline backend engineering and rigorous code reviews, yet tend to be overly defensive without structured contracts and force constant context-switching into separate terminals or desktop apps.

`codex-orchestrator` introduces a **standalone third operating mode (`/codex`)** alongside native **Orchestrator** and **`/swarm`**, cleanly separating the **Superagent control layer** from a **dual-family Subagent execution layer**:

| Layer | Runtime & Model Selection | Primary Responsibilities | Quota Pool |
| :--- | :--- | :--- | :--- |
| **Superagent (Master)** | **Any single model** you choose in Antigravity's model picker (e.g., Gemini Neon, Claude Opus) | Clarification, architecture planning, disjoint write-set splitting, hotspot config files, diff review, and deterministic merging | Active AGY Master model quota |
| **AGY Native Subagents** | Built-in `invoke_subagent` / `define_subagent` (`inherit` / `pro` / `flash` / `flash_lite`) | Multi-directory read-only codebase research (`repo-researcher`), frontend UI/CSS/interactive components, and tasks requiring browser/network/AGY native tools | Gemini AI Pro quota |
| **Codex Offline Subagents** | Official `@openai/codex` CLI (`gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.1-terra`, `gpt-6-luna`, etc.) | Multi-file backend logic, algorithms, parsers, cross-file mechanical refactors, offline unit-test healing, and high-effort read-only cross-reviews (`codex_review`) | ChatGPT Plus quota |

- **Zero Idle Token Overhead**: Ships **no global `rules/AGENTS.md`**. Regular chats, native Orchestrator, and active `/swarm` sessions pay **0 rule tokens** and stay physically isolated by lifecycle hooks.
- **First-Class Slash Ergonomics**: `/codex`, `/codex-off`, and `/codex-config` are registered native AGY slash skills (highlighted with `/` autocomplete), and leading multi-slash chains (such as `/grill-me /codex ...` or `/plan /codex-off`) are supported seamlessly; `/codex-config` works anytime in both IDE and `agy-cli` without unlocking `/codex`, syncing globally via `$PLUGIN_DATA/config.json`.

---

## Core Mechanisms & Four Foundational Pillars

### 1. Dual-Subscription Quota Awareness & "Downgrade Model, Not Intelligence"

- **Side-by-Side Remaining % Bars**: The side-pane console renders both **Codex official 5h / 7d remaining %** and **live AGY Gemini 5h / 7d remaining %** (read safely via read-only `agy usage` CLI with 60s caching and background stale-while-revalidate refresh), giving an instant `100% -> 80%` view of both subscriptions.
- **Configurable Thresholds & Fallback Models**: Open `QUOTA -> Policy` in the side pane to customize independent `Low / Crit %` thresholds, fallback subagent models, and fallback reasoning effort for Codex and AGY (while the Superagent Master model always stays under your direct control in Antigravity).
- **Core Rule — Downgrade Model, Keep High Reasoning**:
  - Defaults to **`codexFallbackEffort: "high"`**. Under `low` / `critical` Codex quota pressure, `codex-bridge` can automatically route `Auto` dispatches to your cheaper fallback model (e.g., `gpt-6.1-terra` or `gpt-6-luna`), while **preserving `high` reasoning intensity by default** (gracefully stepping `high -> medium -> default` only if the fallback model lacks a higher tier) rather than blindly dropping to low-quality shallow output.
  - When AGY quota tightens, the Superagent offloads heavy multi-file implementation/testing to Codex and routes necessary AGY subagent tasks to your configured fallback tier (e.g., `flash` / Hydrogen).
  - Under healthy quota, **`Auto`** lets the Superagent choose reasoning effort per task (`low` / `medium` / `high` / `xhigh` / `max`), or you can pin any tier supported by the active model (including `Ultra`) in the side pane.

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
- **Dynamic Model & Effort Probing**: Reads live `model/list` capabilities from local Codex CLI with an **`Auto (Codex Default)`** option that automatically tracks future default model upgrades (e.g. `gpt-6.3-sol`), plus `Auto` (Superagent-selected) or pinned effort tiers (`Low` / `Med` / `High` / `XHigh` / `Max` / `Ultra`).
- **Dual Quota Pool & `Policy` Drawer**: Displays `Codex 5h / 7d` and `AGY 5h / 7d` remaining % bars side by side (hover for reset countdowns and Claude/GPT remaining %), plus an expandable `Policy` drawer to tune low-quota limits, fallback models, and high-effort fallback behavior.
- **Live Active Worker Monitor & Prompt Cache**: Expandable `ACTIVE` job cards display the task `objective`, `model · effort` tag, live token/cache counters, streaming `THINKING` summaries, scrollable `STEPS` timeline, live `OUTPUT` preview, and running `Log` access with 1.5s adaptive polling (0s when idle) — alongside a 7-day cache sparkline, conversation-scoped `Threads` reset, clickable `RECENT` `.md` reports & `fileView` `[Diff]` panes, full hover tooltips, and a collapsible lifecycle drawer.

---

## Prerequisites

| Requirement | Version / Details | Notes |
| :--- | :--- | :--- |
| **Node.js** | `>= 20.0.0` | Runs the pure-ESM, zero-port Stdio MCP bridge and lifecycle manager |
| **Git** | `>= 2.30` | Powers `git stash create` snapshots and `git worktree` + `git apply --3way` merges (non-git directories fall back to file-hash snapshots automatically) |
| **Official Codex CLI** | `@openai/codex` | Install via `npm i -g @openai/codex` (verified on `0.174.0`) |
| **Antigravity** | Plugin / Hooks / MCP App support | Start `/codex` in a single-model conversation; local `agy` CLI enables live read-only `agy usage` AGY quota bars |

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
agy-orch config --gateway-threshold 30 --agy-account work
agy-orch watch --once --no-quota
agy-orch gateway --help
agy-orch plugin status
agy-orch agy-mcp
```

`config` reads `$PLUGIN_DATA/config.json` and the Gateway state. Its interactive menu edits model, effort, and quota policy. Use `--gateway-threshold` to set the approval threshold (0–100) for the selected AGY account (default `default`). `watch` shows the Gateway project count, pending approval task IDs, and pending worktree task IDs below IDE activity (supports `--json`). Both commands accept `--data-dir` and `--gateway-data-dir`. Gateway state defaults to `~/.gemini-codex-gateway`.

`plugin` handles install, update, uninstall, status, and doctor. `agy-mcp` starts the AGY worker Stdio server for Codex CLI or another MCP host. `gateway` manages repo registration, pairing, local approvals, and isolated worktree review (`worktrees` / `diff` / `merge` / `discard`) from a source checkout or the standalone bundle. See the [Gemini Gateway guide](gemini-gateway/README.md).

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

### 1. Sign In & Configure Quota Policy
1. Open Antigravity's right side-pane **`+` / Plugins -> `codex-orchestrator`**.
2. If the status bar shows `Auth Required`, click **`Sign in with ChatGPT`** to complete official OAuth2 PKCE (or Device Code on headless hosts; terminal `codex login` works too).
3. Select your primary Codex model (e.g., `gpt-6.2-sol`) and effort mode (`Auto` recommended), and optionally expand `QUOTA -> Policy` to configure low-quota thresholds, fallback models (e.g., `gpt-6.1-terra` / `flash`), and fallback effort (`High` by default).

### 2. Activate or Disable `/codex` in a Single-Model Conversation
1. Open a **single-model** conversation and choose your Superagent Master model in Antigravity (never inside native Orchestrator or an active `/swarm`).
2. Start with `/codex` (leading multi-slash chains such as `/grill-me /codex ...` or `/plan /codex ...` also work):
   ```text
   /codex Implement an incremental sync queue with offline unit tests in src/queue/ and a status view in src/ui/
   ```
3. Follow-up turns in the same conversation stay unlocked automatically without repeating `/codex`.
4. Send **`/codex-off`** (registered native slash skill with `/` autocomplete) anytime to immediately re-engage the physical `codex_*` lock.

### 3. Using & Monitoring in `agy-cli` (Terminal)
`agy-cli` runs `/codex`, `/codex-off`, `/codex-config`, all 5 lifecycle hooks, and the MCP bridge natively with dual-entry configuration and dual-track visibility:
- **Global Config Anytime**: Run `/codex-config` right inside `agy-cli` chat (no `/codex` unlock required, e.g. `/codex-config model=auto effort=auto fallback=gpt-6.1-terra`) or run zero-token **`agy-orch config`** from any project terminal. Plugin changes write atomically to `$PLUGIN_DATA/config.json` and sync immediately with Antigravity IDE.
- **Dual-Track Live Visibility**: Chat receives 0-token rich Markdown progress cards (`objective`, `THINKING` summary, recent `STEPS`, and live tokens) automatically, while a split terminal running **`agy-orch watch`** streams a 1s live ANSI monitor (`q` quit, `r` refresh quota, `c` config).

### 4. Automatic 3-Way Task Routing

| Task Type | Assigned Owner | Isolation & Verification |
| :--- | :--- | :--- |
| Clarification, planning, single-file `< 40 LOC` edits, hotspot configs, package installs, git commits | **Superagent Master (Direct)** | Main workspace directly |
| Multi-directory read-only codebase exploration & call-graph tracing | **AGY Native Researcher** (`repo-researcher`, Flash) | `inherit` read-only contract, reactive wakeup |
| Frontend UI, CSS/theming, interactive components, browser/network tasks | **AGY Native Writer** (`define_subagent`, `inherit`/`pro`/`flash` by quota) | Disjoint `targetFiles`, live preview or `share`/`branch` isolation |
| Multi-file backend logic, algorithms, refactors, offline test healing | **Codex Offline Worker** (`codex_dispatch` / `codex_run`) | Isolated `git worktree` + `git apply --3way` after Master review |
| Pre-merge security or core architecture cross-review | **Codex Read-Only Review** (`codex_review`, default `high`) | `read-only` sandbox, max 1–2 rounds |

---

## Gemini Gateway (Remote Controlled Read/Write)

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
    U["User (/codex · /codex-off · codex-orchestrator aux_pane · Gemini Apps Gem)"]

    subgraph CTRL["Antigravity Control Plane (Superagent Single Model)"]
        M["Superagent Master\nPlan / Disjoint Write-Sets / Quota-Aware Routing / Review & Merge"]
        SK["skills/codex & skills/codex-off & skills/codex-config\nLoaded on demand (0 idle rules/AGENTS.md)"]
        HG["Lifecycle Hooks (hooks.json)\nPreInvocation · PreToolUse · PostToolUse · PostInvocation · Stop"]
        M -.-> SK
        M -.-> HG
    end

    subgraph GEM["AGY Native Subagent Family (Gemini AI Pro Quota)"]
        G_RES["repo-researcher (Read-only · Flash)"]
        G_UI["Frontend / UI / General Writer (define_subagent · Disjoint Write-Set)"]
    end

    subgraph CORE["Shared Core & Unified Control Layer (packages/)"]
        PC["packages/core\nPlatform Paths · Atomic State Store · agy usage Parser"]
        PW["packages/agy-worker\nAGY Driver · Stdio MCP (agy-mcp: agy_quota / agy_review)"]
        PCLI["packages/cli (agy-orch / codex-orch)\nconfig · watch · gateway · plugin · agy-mcp"]
        PC --> PW
        PC --> PCLI
    end

    subgraph GW["Gemini Gateway (gemini-gateway/)"]
        GWS["server.mjs & cli.mjs\nOAuth2 PKCE · Streamable HTTP MCP · worktrees/diff/merge/discard"]
        GWT["tasks.mjs & store.mjs & workers.mjs\nSecret-Safe project_tree · auto Routing · Worktree Write & Offline verifyCommand"]
        GWS --> GWT
    end

    subgraph BRIDGE["Cross-Platform Zero-Port Stdio MCP Proxy (bridge/)"]
        MCP["server.mjs\n5 Model Tools + codex_ui_open + 4 App-Only Tools + read-only agy usage"]
        ST["state-store.mjs\nPer-conversation threads · atomic JSON · quota policy · metrics.jsonl"]
        GP["guard-policy.mjs\nFrozen anti-defensive prefix · 1x no_op nudge · 2-round stop-loss"]
        WT["worktree-manager.mjs\ngit stash create · isolated worktree · non-git snapshot · 3-way merge"]
        SUM["summarizer.mjs\n.log/.diff/.md offload · <=3.5KB receipt · <=240B heartbeat"]
        DRV["driver/ (app-server primary · exec --json fallback)\nStrict offline workspace-write / read-only"]
        MCP --> ST
        MCP --> GP --> WT --> DRV --> SUM
    end

    UI["Native MCP App Side Pane (aux_pane · ui://codex/console.html)\nCodex + AGY Quota Bars · Policy Drawer · Shimmer · .md Reports · fileView Diff"]

    U <--> M
    U <-->|"HTTPS MCP + OAuth2 PKCE"| GWS
    M <-->|"invoke_subagent / send_message"| GEM
    M <-->|"Stdio MCP (<=45s wait cap)"| MCP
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
| [`hooks.test.mjs`](bridge/test/hooks.test.mjs) | Subprocess tests for all 5 lifecycle hooks: fast-path `{}` exit, Orchestrator & active `/swarm` exclusion, concluded-swarm & prose-mention resilience, leading multi-slash chains (`/grill-me /codex`, `/plan /codex-off`), same-turn deduplication, cross-`conversationId` subagent denial, and `Stop` active-job gating |
| [`mcp-server.test.mjs`](bridge/test/mcp-server.test.mjs) | Real Stdio JSON-RPC client verification: stdout purity, exact 10 registered tools (`codex-orchestrator` `aux_pane` entrypoint + 4 `visibility: ["app"]` tools), `ui://codex/console.html` serving, default high-effort fallback & custom quota routing, per-`conversationId` thread isolation, and full dispatch/collect/merge flows |
| [`manage.test.mjs`](bridge/test/manage.test.mjs) | Lifecycle manager tests: clean runtime `copy` staging, fast incremental `update` skipping `npm ci` on matching lock hash, stale file pruning, safe `uninstall` (preserve vs `--purge-data`), non-destructive `dev-link` `plugins.json`, and `agy plugin validate --strict` (0 findings) |
| [`ui-and-plugin.test.mjs`](bridge/test/ui-and-plugin.test.mjs) | Single-file UI bundle size (`<200KB`), `default-src 'none'` CSP check, zero emojis, zero `sidecar://`, zero browser storage, SEP-1865 tokens, `assets/logo.svg`, `skills/codex` / `codex-off` / `codex-config` frontmatter validation, absence of `rules/AGENTS.md`, and zero `console.log` invariant |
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
│   ├── codex/SKILL.md                 # On-demand /codex orchestration SOP (zero rules/)
│   ├── codex-off/SKILL.md             # Native /codex-off disable skill (/ autocomplete)
│   └── codex-config/SKILL.md          # Native /codex-config global config skill (IDE & agy-cli)
├── agents/                            # Static AGY subagent templates (repo-researcher / frontend-ui)
├── bridge/                            # Antigravity /codex MCP, drivers, hooks & sidebar
├── gemini-gateway/                    # Gemini Apps MCP Gateway (Stage-2 read/write · GEM_PROMPT.md)
└── packages/
    ├── core/                          # Shared platform, atomic state & quota code
    ├── agy-worker/                    # AGY worker & Stdio MCP server (agy-mcp)
    └── cli/                           # Unified agy-orch / codex-orch CLI
```

---

## FAQ

- **When switching to a cheaper fallback model under low quota, does thinking quality drop to `low`?**
  No. The default policy is **`codexFallbackEffort: "high"` (downgrade model, not intelligence)**: under quota pressure `codex-bridge` routes `Auto` dispatches to your configured fallback model (such as `gpt-6.1-terra` or `gpt-6-luna`) while keeping `high` reasoning effort by default. You can customize this anytime in the side-pane `QUOTA -> Policy` drawer.
- **When I start a new Antigravity conversation, will Codex reuse stale memory from a previous chat?**
  No. Codex threads are physically isolated by `workspaceHash + conversationId + scopeKey`. A new AGY conversation always starts clean Codex threads, while follow-ups inside the same conversation reuse warm threads for high prompt cache hit rates.
- **Can I activate `/codex` in a conversation that previously ran `/swarm`?**
  Yes. `session-gate.mjs` checks authoritative `.system_generated/swarm/members.json` and `board.jsonl` state: once all task workers are terminated or the coordinator has posted `[done]`, `/codex` unlocks cleanly while reminding the model not to call swarm tools. Active/working swarms remain blocked.
- **How do I sync edits after modifying or pulling the repository?**
  Run `npm run plugin:update` for a fast incremental sync and automatic AGY MCP refresh (or restart `codex-orchestrator_bridge` in Antigravity's MCP Servers settings if running outside an AGY terminal).
- **Why does `uninstall` preserve `$PLUGIN_DATA` by default?**
  `$PLUGIN_DATA` stores your model & quota policy preferences (`config.json`), run artifacts (`runs/*.log` / `.diff` / `.md`), and metrics (`metrics.jsonl`). Keeping it preserves history across reinstalls and upgrades; pass `--purge-data` when you want a complete wipe.
