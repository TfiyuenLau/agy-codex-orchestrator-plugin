---
name: codex-config
description: >-
  View or update global `codex-orchestrator` configuration (Codex model / Auto
  default tracking, reasoning effort, and Codex/AGY low-quota fallback policy)
  from Antigravity IDE or `agy-cli`. Persists atomically to shared
  `$PLUGIN_DATA/config.json` so changes sync immediately across IDE and CLI.
---

# `/codex-config` Global Configuration Manager

Use this skill whenever the user invokes `/codex-config` (in Antigravity IDE or `agy-cli`) to inspect or update global `codex-orchestrator` settings.

> [!NOTE]
> `codex_manage` actions `get_config`, `set_config`, and `status` are allowed even when `/codex` execution mode is not active. Do **not** invoke `codex_dispatch`, `codex_run`, `codex_review`, or `codex_collect` during `/codex-config`.

## Procedure

1. **Always inspect current state first** by calling:
   `codex_manage(action="get_config")`
   This returns:
   - `config`: current `selectedModel` (`null` = `Auto (Codex Default)`), `defaultEffort`, and `quotaPolicy`
   - `models`: dynamically probed Codex `available` models (with each model's `supportedEfforts`) and `defaultModel`
   - `quota`: live Codex official 5h/7d remaining % and live AGY Gemini 5h/7d remaining % (via read-only `agy usage`)

2. **If the user asked only to view settings** (e.g., `/codex-config` with no change request):
   - Render a concise Markdown summary showing:
     - Active Codex Model (`Auto (Codex Default: <defaultModel>)` when `selectedModel` is `null`, or pinned ID)
     - Default Effort (`auto` or pinned tier) + supported efforts for the active model
     - Low-Quota Policy (`codexLowQuotaPct`, `codexCriticalQuotaPct`, `codexFallbackModel`, `codexFallbackEffort`, `agyLowQuotaPct`, `agyFallbackSubagentModel`)
     - Live Codex & AGY 5h/7d remaining percentages
     - Quick examples of how to change settings via `/codex-config ...` or zero-token terminal `codex-orch config` / `codex-orch watch`.

3. **If the user requested changes** (natural language or `key=value`, e.g. `/codex-config model=auto effort=auto fallback=gpt-6.1-terra fallbackEffort=xhigh low=15 agyFallback=flash`):
   - Validate any requested model ID against `models.available` (accept `auto` / `default` / `null` to set `selectedModel: null`, and `none` / `null` to clear `codexFallbackModel`).
   - Validate any requested effort tier against the target model's `supportedEfforts` (or `auto`).
   - Validate `agyFallbackSubagentModel` is one of `flash`, `flash_lite`, `pro`, `inherit`.
   - Call `codex_manage(action="set_config", selectedModel=..., defaultEffort=..., quotaPolicy={...})` passing ONLY the changed fields (unspecified sibling fields are preserved automatically).
   - Confirm the persisted values in a short before/after table and remind the user that the update is synced globally across both Antigravity IDE and `agy-cli`.
