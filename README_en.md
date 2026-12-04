<div align="center">

<img src="assets/logo.svg" alt="codex-orchestrator logo" width="84" height="84" />

# codex-orchestrator

**Standalone `/codex` Heterogeneous 1-Hop Orchestration Mode for Antigravity**

Pair a single **Antigravity Master model** (Gemini AI Pro) with **offline Codex CLI workers** (ChatGPT Plus via official `@openai/codex`) and **native Gemini subagents** — zero always-on rules, zero HTTP ports, zero background daemons.

[![Version](https://img.shields.io/badge/version-1.0.0-111827?style=flat-square)](plugin.json)
[![Node](https://img.shields.io/badge/node-%3E%3D20.0.0-16a34a?style=flat-square)](bridge/package.json)
[![Platforms](https://img.shields.io/badge/platform-Windows%20%7C%20WSL%20%7C%20Linux%20%7C%20macOS-2563eb?style=flat-square)](#installation--lifecycle-management)
[![Tests](https://img.shields.io/badge/tests-57%20passing-16a34a?style=flat-square)](#development-build--testing)

[简体中文](README.md) · **English**

</div>

---

## Table of Contents

- [Why `codex-orchestrator`?](#why-codex-orchestrator)
- [Core Highlights](#core-highlights)
- [Prerequisites](#prerequisites)
- [Installation & Lifecycle Management](#installation--lifecycle-management)
- [Usage Guide](#usage-guide)
- [Architecture & Safety Boundaries](#architecture--safety-boundaries)
- [Development, Build & Testing](#development-build--testing)
- [Repository Layout & Design Docs](#repository-layout--design-docs)
- [FAQ](#faq)

---

## Why `codex-orchestrator`?

If you subscribe to both **Gemini AI Pro** (Antigravity) and **ChatGPT Plus** (Codex CLI), heavy engineering sessions often hit two bottlenecks:
1. **Fast AGY Quota Burn**: Multi-file backend implementations, mechanical refactors, and iterative unit-test fixing bloat the Master model's context and consume Pro quota rapidly.
2. **Friction Driving Codex Manually**: `gpt-6.2-sol` excels at offline backend work and thorough code review, yet tends to be overly defensive without structured contracts and forces context-switching into separate terminals or desktop apps.

`codex-orchestrator` introduces a **standalone third operating mode (`/codex`)** alongside native **Orchestrator** and **`/swarm`**:
- **Never Open the Codex App**: Drives the official `@openai/codex` CLI (`app-server` primary + `exec --json` fallback) via standard ChatGPT OAuth2 over a zero-port Stdio MCP bridge.
- **Zero Idle Token Overhead**: Ships **no `rules/AGENTS.md`**. Regular chats, native Orchestrator, and `/swarm` pay **0 rule tokens** and are physically isolated by lifecycle hooks.
- **Lean Master Context**: The single Master model (e.g., Gemini Neon / Carbon / Opus) focuses on planning, disjoint write-set splitting, diff review, and merging; raw sub-agent logs offload to `$PLUGIN_DATA/runs/`, returning strictly **`<= 3,500`-char** Unified Execution Receipts.

---

## Core Highlights

- **Heterogeneous 1-Hop Star Orchestration**
  - **Master (Gemini AI Pro)**: Clarification, adaptive planning, hotspot boundary files, diff review, and safe merging.
  - **Offline Execution & Cross-Review (Codex CLI / Sol 6.2)**: Multi-file backend logic, algorithms, mechanical refactors, offline test healing, and high-effort read-only cross-review (`codex_review`).
  - **Native Gemini Subagents**: Fast read-only codebase research (`repo-researcher`, Flash) and frontend/UI/CSS implementation (`define_subagent` with write tools, Neon / Flash), with user-configurable low-quota thresholds (`Low / Crit %`) and fallback subagent models for both Codex and AGY right inside the side-pane `QUOTA -> Policy` drawer (while the Master model remains selected directly in AGY).
- **Sol 6.2 Guardrails & Dual-End Prompt Caching**
  - Byte-identical anti-defensive prefix + Closed-World Task Contracts (paths and line ranges instead of pasting large source files).
  - `workspaceHash + scopeKey` thread reuse (automatic lossless rotation at 6 turns, 30 min idle, or model switch with `<= 10`-line handoff cards), routinely achieving **95%+** prompt cache hit rates on follow-up turns.
  - `no_op_refusal` auto-detection (at most 1 same-thread nudge), **2-round `ESCALATE_TO_MASTER` stop-loss**, and automatic 429 cooldown fallback to Gemini.
- **Native Side-Pane Console (`aux_pane` · MCP App)**
  - Open **`codex-orchestrator`** directly from Antigravity's right side-pane `+ / Plugins` menu (self-contained SEP-1865 single-file HTML, compliant with `default-src 'none'` CSP and live light/dark host theming).
  - One-click ChatGPT OAuth / Device Code sign-in, dynamic model-probed reasoning effort selector (`Auto` lets the Master choose per task, or pin `Low` / `Med` / `High` / `XHigh` / `Max` / `Ultra`), remaining-percentage 5h/weekly quota bars (`100% -> 80%`), hover tooltips across controls, readable Markdown run reports (`RECENT` -> `.md`) & native `fileView` `[Diff]` links, and a collapsible lifecycle drawer.
- **Cross-Platform, Zero-Port Lifecycle Manager**
  - Pure ESM Node.js (`>= 20`) with zero native C++ addons, zero listening HTTP ports, and zero background daemons across **Windows, WSL, Linux, and macOS**.
  - Ships an interactive TUI menu (`npm run plugin`) plus non-interactive CLI commands for clean install, fast incremental updates, diagnostics, and safe uninstall.

---

## Prerequisites

| Requirement | Version / Details | Notes |
| :--- | :--- | :--- |
| **Node.js** | `>= 20.0.0` | Runs the Stdio MCP bridge and lifecycle manager |
| **Git** | `>= 2.30` | Powers `git stash create` snapshots and `git worktree` + `git apply --3way` merges (non-git workspaces fall back to file-hash snapshots automatically) |
| **Official Codex CLI** | `@openai/codex` | Install via `npm i -g @openai/codex` (verified on `0.173.0`) |
| **Antigravity** | Plugin / Hooks / MCP App support | Start `/codex` from a single-model conversation |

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

The interactive menu inspects your local environment (Node, Git, Codex CLI auth, UI build freshness, and AGY mount status) and guides you through installing, updating, switching mount modes, running diagnostics, or uninstalling.

### 2. Direct CLI Commands

| Command | Equivalent | What It Does |
| :--- | :--- | :--- |
| `npm run plugin` | `node scripts/manage.mjs` | Opens the interactive TUI lifecycle menu |
| `npm run plugin:install` | `node scripts/manage.mjs install` | Rebuilds UI if stale, stages clean runtime files to `~/.gemini/config/plugins/codex-orchestrator/`, installs production dependencies, validates via `agy plugin validate --strict`, and refreshes the live AGY MCP server |
| `npm run plugin:update` | `node scripts/manage.mjs update` | **Fast incremental sync**: copies only modified runtime files, prunes stale files, rebuilds UI when `src/` changed, skips `npm ci` when `bridge/package-lock.json` hash matches, and refreshes AGY MCP |
| `npm run plugin:status` | `node scripts/manage.mjs status` | Prints mount mode (`copy` / `dev-link`), version, paths, and whether the source repo has newer edits (`--json` supported) |
| `npm run plugin:doctor` | `node scripts/manage.mjs doctor` | Checks Node / npm / Git / Codex CLI auth / runtime files / zero `rules/AGENTS.md` invariant / `agy plugin validate --strict` |
| `npm run plugin:uninstall` | `node scripts/manage.mjs uninstall` | Removes the plugin mount while **preserving** `$PLUGIN_DATA` (configs, threads, logs, metrics) by default; pass `--purge-data` to delete plugin data too |

### 3. Mount Modes: Copy vs. Dev-Link

- **Copy Mode (`--mode=copy`, Default — Recommended)**
  ```bash
  npm run plugin:install
  ```
  Stages strictly runtime files (`plugin.json`, `assets/logo.svg`, `mcp_config.json`, `hooks.json`, `skills/`, `agents/`, `bridge/*.mjs`, `bridge/driver/`, `bridge/hooks/`, `bridge/ui/dist/console.html`, production `node_modules`) into `~/.gemini/config/plugins/codex-orchestrator/` (Windows: `%USERPROFILE%\.gemini\config\plugins\codex-orchestrator\`), ensuring consistent discovery across all OSes (avoiding Windows junction scanner skips).
- **Dev-Link Mode (`--mode=dev-link`, Zero-Copy Local Development)**
  ```bash
  node scripts/manage.mjs install --mode=dev-link
  ```
  Non-destructively adds this repository to `~/.gemini/config/plugins.json` (preserving all pre-existing `entries` and `inherits`). Switching between `copy` and `dev-link` automatically cleans up the previous mount so there is never a duplicate plugin collision.

---

## Usage Guide

### 1. Sign In & Open the Side-Pane Console
1. Open Antigravity's right side-pane **`+` / Plugins** menu and select **`codex-orchestrator`**.
2. If the status bar shows `Auth Required`, click **`Sign in with ChatGPT`** to complete the official OAuth2 PKCE flow (or device code in headless environments; terminal `codex login` works too).
3. Choose your preferred Codex model (e.g., `gpt-6.2-sol`) and reasoning effort: default **`Auto`** lets the Master choose effort per task based on complexity and remaining quota, or pin any tier supported by the selected model (`Low` / `Med` / `High` / `XHigh` / `Max` / `Ultra`); preferences persist immediately to `$PLUGIN_DATA/config.json`.

### 2. Activate `/codex` in a Single-Model Conversation
1. Open a **single-model** conversation (e.g., Gemini Neon / Carbon / Claude Opus — never inside native Orchestrator or an active `/swarm` session).
2. Prefix your request with `/codex`:
   ```text
   /codex Implement an incremental sync queue with offline unit tests in src/queue/ and a status view in src/ui/
   ```
3. Subsequent turns in the same conversation stay unlocked automatically without repeating `/codex`.
4. Send `/codex-off` anytime in the same conversation to re-engage the physical tool lock.

### 3. Automatic 3-Way Task Routing

| Task Type | Assigned Owner | Isolation & Verification |
| :--- | :--- | :--- |
| Clarification, planning, single-file `< 40 LOC` edits, hotspot configs, package installs, git commits | **Master Model (Direct)** | Main workspace directly |
| Multi-directory read-only codebase exploration & call-graph tracing | **Gemini Native Researcher** (`repo-researcher`) | `inherit` read-only contract, reactive wakeup |
| Frontend UI, CSS/theming, interactive components | **Gemini Native UI Writer** (`define_subagent` with write tools) | Disjoint `targetFiles`, live workspace preview |
| Multi-file backend logic, algorithms, refactors, offline test healing | **Codex Offline Worker** (`codex_dispatch` / `codex_run`) | Isolated `git worktree` + `git apply --3way` after Master review |
| Pre-merge security or core architecture cross-review | **Codex Read-Only Review** (`codex_review`, `effort: "high"`) | `read-only` sandbox, max 1–2 rounds |

---

## Architecture & Safety Boundaries

```mermaid
flowchart TB
    U["User (/codex in single-model chat · codex-orchestrator aux_pane)"]

    subgraph CTRL["Antigravity Control Plane (Gemini AI Pro)"]
        M["Master Model\nClarify / Plan / Disjoint Write-Sets / Review & Merge"]
        SK["skills/codex/SKILL.md\nLoaded on demand only after /codex (0 idle rules)"]
        HG["Lifecycle Hooks (hooks.json)\nPreInvocation: /codex lock & Orchestrator/Swarm exclusion\nPreToolUse: physical deny on codex_* unless Master unlocked\nPostToolUse + PostInvocation: 0-token user_markdown progress\nStop: active-jobs / pending-worktree safeguard"]
        M -.-> SK
        M -.-> HG
    end

    subgraph GEM["Native Gemini Subagents (AGY Built-in)"]
        G_RES["repo-researcher (Read-only research)"]
        G_UI["Frontend / UI Writer (Disjoint targetFiles)"]
    end

    subgraph BRIDGE["Cross-Platform Stdio MCP Proxy (bridge/ · Zero Ports)"]
        MCP["server.mjs\n5 Model Tools + codex_ui_open + 4 App-Only Tools"]
        ST["state-store.mjs\n$PLUGIN_DATA atomic JSON + metrics.jsonl"]
        GP["guard-policy.mjs\nFrozen anti-defensive prefix · 1x nudge · 2-round stop-loss"]
        WT["worktree-manager.mjs\ngit stash create · isolated worktree · 3-way merge"]
        SUM["summarizer.mjs\n.log/.diff offload · <=3.5KB receipt · <=240B heartbeat"]
        DRV["driver/ (app-server primary · exec --json fallback)\nStrict offline workspace-write / read-only"]
        MCP --> ST
        MCP --> GP --> WT --> DRV --> SUM
    end

    UI["MCP App Side Pane (aux_pane · ui://codex/console.html)\nSingle app_get_state · 3s/0s adaptive poll · Shimmer · fileView"]

    U <--> M
    M <-->|"invoke_subagent / send_message"| GEM
    M <-->|"Stdio MCP (<=45s wait cap)"| MCP
    U <-->|"0 model tokens"| UI
    UI <-->|"postMessage -> app_*"| MCP
    UI -.->|"toggle-aux-pane (fileView)"| U
```

### Security & Compliance Invariants
1. **Official Auth Only**: Uses official `@openai/codex` CLI and `codex login` (OAuth2 PKCE / Device Code). Never reads `auth.json`, scrapes web cookies, or routes through third-party proxies.
2. **Strict Offline Sandbox**: Enforces `sandbox: workspace-write`, `network_access: false`, and `approval_policy: never` (no network calls, no package installs, no `git commit/push`). Missing dependencies return a single-line `BLOCKER:` for the Master to resolve with user consent.
3. **Hard 1-Hop Isolation**: `pre-guard.mjs` binds `codex_*` execution strictly to the unlocked Master `conversationId`, physically blocking nested `codex_*` calls from any Gemini subagent.

---

## Development, Build & Testing

Run commands from the repository root (or inside `bridge/`):

```bash
npm run build:ui        # Rebuild single-file bridge/ui/dist/console.html via esbuild
npm test                # Run the full node:test suite
npm run plugin:doctor   # Run strict plugin validation & environment diagnostics
```

### Automated Test Suites (`bridge/test/` · 57/57 Passing)

| Suite | Coverage |
| :--- | :--- |
| [`core.test.mjs`](bridge/test/core.test.mjs) | Cross-platform path boundaries, Windows junction/symlink linking, atomic `$PLUGIN_DATA` store isolation, frozen prefix invariance, `no_op_refusal` 1x nudge & 2-round escalation, 6-turn/30m/model rotation, and `<=3500`-char receipts (including 2400-char review summaries) |
| [`worktree.test.mjs`](bridge/test/worktree.test.mjs) | Real git repo `git stash create` baselines, isolated worktrees with dirty carry-over & `node_modules` linking, untracked diffs, `git apply --3way` clean merge & conflict preservation, plus non-git baseline snapshot diffing |
| [`driver.test.mjs`](bridge/test/driver.test.mjs) | Mocked `AppServerDriver` NDJSON flows (`model/list`, multi-turn token deltas, `rate_limits`, live activity, `turn/interrupt`, 429 propagation), `ExecJsonDriver` fallback, `DriverManager` downgrade, and live read-only `codex app-server` handshake smoke check |
| [`hooks.test.mjs`](bridge/test/hooks.test.mjs) | Subprocess tests for all 5 lifecycle hooks: fast-path `{}` exit, Orchestrator & active `/swarm` exclusion, concluded-swarm & prose-mention resilience, same-turn `PreInvocation` deduplication, cross-`conversationId` subagent denial, and `Stop` active-job gating |
| [`mcp-server.test.mjs`](bridge/test/mcp-server.test.mjs) | Real Stdio JSON-RPC client verification: stdout purity, exact 10 registered tools (`codex-orchestrator` `aux_pane` entrypoint + 4 `visibility: ["app"]` tools), `ui://codex/console.html` serving, `state.plugin` metadata, and full dispatch/collect/merge flows |
| [`manage.test.mjs`](bridge/test/manage.test.mjs) | Lifecycle manager tests: clean runtime `copy` staging, fast incremental `update` skipping `npm ci` on matching lock hash, stale file pruning, safe `uninstall` (preserve vs `--purge-data`), non-destructive `dev-link` `plugins.json`, and `agy plugin validate --strict` (0 findings) |
| [`ui-and-plugin.test.mjs`](bridge/test/ui-and-plugin.test.mjs) | Single-file UI bundle size (`<200KB`), `default-src 'none'` CSP check, zero emojis, zero `sidecar://`, zero browser storage, SEP-1865 tokens, `assets/logo.svg` validation, absence of `rules/AGENTS.md`, and zero `console.log` invariant |

---

## Repository Layout & Design Docs

```text
codex-orchestrator/
├── package.json                       # Root lifecycle & test convenience scripts
├── plugin.json                        # AGY plugin manifest (with logo: assets/logo.svg)
├── assets/logo.svg                    # Theme-adaptive square plugin emblem
├── mcp_config.json                    # Stdio MCP server config (${PLUGIN_ROOT} / ${PLUGIN_DATA})
├── hooks.json                         # 5 lifecycle hook bindings
├── scripts/
│   ├── manage.mjs                     # Cross-platform zero-dep TUI & CLI lifecycle manager
│   ├── install.ps1 / install.sh       # PowerShell / POSIX wrappers
├── skills/codex/SKILL.md              # On-demand orchestration SOP (zero rules/)
├── agents/                            # Static Gemini subagent templates (repo-researcher / frontend-ui)
├── bridge/                            # Pure ESM Node.js >=20 MCP server, drivers, hooks & UI
└── docs/                              # Architecture blueprints & native AGY analyses
```

<details>
<summary>Design Documentation Index (<code>docs/</code>)</summary>

| Document | Description |
| :--- | :--- |
| [`docs/codex_orchestrator_blueprint.md`](docs/codex_orchestrator_blueprint.md) | Initial engineering blueprint: third-mode positioning, 9 locked decisions, hooks isolation, and dual-driver spec |
| [`docs/00-architecture-synthesis-and-transplant-plan.md`](docs/00-architecture-synthesis-and-transplant-plan.md) | Top-level architecture synthesis and Orchestrator / `/swarm` transplant matrix |
| [`docs/01-agy-swarm-analysis.md`](docs/01-agy-swarm-analysis.md) | Analysis of native `/swarm` protocol, state machine, and `swarm_board` |
| [`docs/02-agy-orchestrator-and-subagent-analysis.md`](docs/02-agy-orchestrator-and-subagent-analysis.md) | Analysis of native Orchestrator planning, subagent reactive wakeup, and hook gating |
| [`docs/03-agy-ui-and-subagent-ux-analysis.md`](docs/03-agy-ui-and-subagent-ux-analysis.md) | Sidecar vs. MCP App trade-offs, 5-layer observability, and side-pane UI refinements |
| [`docs/04-heterogeneous-subagent-architecture.md`](docs/04-heterogeneous-subagent-architecture.md) | Heterogeneous 1-Hop orchestration across Codex CLI workers and native Gemini subagents |

</details>

---

## FAQ

- **Can I activate `/codex` in a conversation that previously ran `/swarm`?**
  Yes. `session-gate.mjs` checks authoritative `.system_generated/swarm/members.json` and `board.jsonl` state: once all task workers are killed or the coordinator has posted `[done]`, `/codex` unlocks cleanly while reminding the model not to call swarm tools. Active/working swarms remain blocked.
- **How do I sync edits after pulling or modifying the repository?**
  Run `npm run plugin:update` for a fast incremental sync and automatic AGY MCP refresh (or restart `codex-orchestrator_codex-bridge` in Antigravity's MCP Servers settings if running outside an AGY terminal).
- **Why does `uninstall` keep `$PLUGIN_DATA` by default?**
  `$PLUGIN_DATA` stores your model preferences, execution logs (`runs/*.log` / `.diff`), and 5h/7d metrics (`metrics.jsonl`). Keeping it preserves history across reinstalls and upgrades; pass `--purge-data` (or confirm in the interactive menu) when you want a complete wipe.
