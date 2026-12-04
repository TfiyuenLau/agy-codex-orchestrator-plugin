---
name: codex-off
description: >-
  Disable `/codex` orchestration mode for the current conversation and restore
  normal single-model mode with the physical `codex_*` tool lock re-engaged.
---

# `/codex-off` — Disable `/codex` Mode

`/codex` orchestration mode has been disabled for this conversation by `session-gate.mjs`.

- Do NOT call `codex_run`, `codex_dispatch`, `codex_collect`, `codex_review`, or `codex_manage` in subsequent turns unless the user explicitly invokes `/codex` again.
- Continue responding normally in standard single-model mode.
