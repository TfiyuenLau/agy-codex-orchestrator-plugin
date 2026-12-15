---
name: agy-orch-off
description: >-
  Disable `/agy-orch` (and backward-compatible alias `/codex`) orchestration
  mode for the current conversation and restore normal single-model mode with
  the physical `codex_*` tool lock re-engaged.
---

# `/agy-orch-off` — Disable `/agy-orch` Mode

`/agy-orch` orchestration mode (also triggered via backward-compatible alias `/codex-off`) has been disabled for this conversation by `session-gate.mjs`.

- Do NOT call `codex_run`, `codex_dispatch`, `codex_collect`, `codex_review`, `codex_manage`, or `gemini_web_*` dispatch/collect tools in subsequent turns unless the user explicitly invokes `/agy-orch` (or `/codex`) again.
- Continue responding normally in standard single-model mode.
