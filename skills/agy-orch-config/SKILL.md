---
name: agy-orch-config
description: >-
  View or update global `codex-orchestrator` configuration (`routingProfile`:
  `balanced` | `quality` | `saver`) and inspect live Codex/AGY model catalog &
  quotas from Antigravity IDE or `agy-cli`. Persists atomically to shared
  `$PLUGIN_DATA/config.json` so changes sync immediately across IDE and CLI.
---

# `/agy-orch-config` Global Configuration Manager

Use this skill whenever the user invokes `/agy-orch-config` (in Antigravity IDE or `agy-cli`) to inspect or update global `codex-orchestrator` autonomous routing settings.

> [!NOTE]
> `codex_manage` actions `get_config`, `set_config`, and `status` are allowed even when `/agy-orch` (or `/codex`) execution mode is not active. Do **not** invoke `codex_dispatch`, `codex_run`, `codex_review`, `codex_collect`, or `gemini_web_dispatch` during `/agy-orch-config`.

## Procedure

1. **Always inspect current state first** by calling:
   `codex_manage(action="get_config")`
   This returns:
   - `config` / `routing`: current `routingProfile` (`balanced` | `quality` | `saver`)
   - `models`: dynamically probed read-only Codex catalog (`available`, `latestSol`, `latestAstra`, `defaultModel`)
   - `quota`: live Codex official 5h/7d remaining % and live AGY Gemini 5h/7d remaining % (via read-only `agy usage`)

2. **If the user asked only to view settings** (e.g., `/agy-orch-config` with no change request):
   - Render a concise Markdown summary showing:
     - Active Routing Profile (`balanced`, `quality`, or `saver`) and what it instructs the Superagent to do
     - Read-only Live Codex Model Catalog (`latestSol`, `latestAstra`, `defaultModel`, total available count)
     - Live Codex & AGY 5h/7d remaining percentages
     - Quick examples of how to switch profiles via `/agy-orch-config profile=quality` or zero-token terminal `agy-orch config --profile quality`, monitor with `agy-orch watch`, or manage Gemini Web sessions with `agy-orch web login|sessions`.

3. **If the user requested changes** (natural language or `key=value`, e.g. `/agy-orch-config profile=quality` or `/agy-orch-config saver`):
   - Validate the requested `routingProfile` is one of `balanced`, `quality`, or `saver` (case-insensitive).
   - Call `codex_manage(action="set_config", routingProfile=...)`.
   - Confirm the persisted `routingProfile` in a short before/after table and remind the user that Superagent autonomously selects subagent models & efforts per task (with an effort floor of `>= medium`), synced globally across Antigravity IDE and `agy-cli`.
