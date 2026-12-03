#!/usr/bin/env sh
# Cross-platform POSIX wrapper for the codex-orchestrator plugin lifecycle manager.
set -eu

if ! command -v node >/dev/null 2>&1; then
  printf 'Error: Node.js (>= 20) is required but was not found on PATH.\n' >&2
  exit 1
fi

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0)"
if [ "$NODE_MAJOR" -lt 20 ] 2>/dev/null; then
  printf 'Error: Node.js >= 20 is required (found: %s).\n' "$(node -v 2>/dev/null || echo unknown)" >&2
  exit 1
fi

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/.." && pwd)"

exec node "$REPO_ROOT/scripts/manage.mjs" "$@"
