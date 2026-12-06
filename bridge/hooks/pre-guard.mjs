import path from 'node:path';
import { isPathInsideWorkspace } from '../platform.mjs';
import {
  extractCodexToolCall,
  getSessionFilePath,
  readJsonSafe,
  readStdinJson,
  resolvePluginDataDir,
  writeOutput,
} from './common.mjs';

function collectCandidatePaths(toolArgs, baseCwd) {
  const paths = [];
  if (!toolArgs || typeof toolArgs !== 'object') {
    return paths;
  }

  const pushPath = (raw) => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    paths.push({
      raw: trimmed,
      resolved: path.isAbsolute(trimmed) ? trimmed : path.resolve(baseCwd, trimmed),
    });
  };

  if (typeof toolArgs.cwd === 'string') {
    pushPath(toolArgs.cwd);
  }

  const effectiveBase =
    typeof toolArgs.cwd === 'string' && toolArgs.cwd.trim()
      ? path.isAbsolute(toolArgs.cwd.trim())
        ? toolArgs.cwd.trim()
        : path.resolve(baseCwd, toolArgs.cwd.trim())
      : baseCwd;

  const targetLists = [
    toolArgs.targetFiles,
    toolArgs.contract?.targetFiles,
    toolArgs.files,
  ];

  for (const list of targetLists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed) continue;
      // Strip trailing glob patterns like `/**` or `/*` for boundary check
      const withoutGlob = trimmed.replace(/([/\\]\*+)+$/, '') || '.';
      paths.push({
        raw: trimmed,
        resolved: path.isAbsolute(withoutGlob)
          ? withoutGlob
          : path.resolve(effectiveBase, withoutGlob),
      });
    }
  }

  return paths;
}

const UNLOCKED_CONFIG_ACTIONS = new Set(['status', 'get_config', 'set_config']);

async function main() {
  const payload = await readStdinJson();
  const { isCodexPluginTool, toolName, toolArgs, category } = extractCodexToolCall(payload);

  // Fast exit for all non-codex tools
  if (!isCodexPluginTool) {
    writeOutput({ decision: 'allow' });
    return;
  }

  // UI & App-only tools are ALWAYS allowed regardless of /codex session lock
  if (category === 'ui') {
    writeOutput({ decision: 'allow' });
    return;
  }

  // Allow read-only status & global config actions via /codex-config even when /codex execution lock is off
  if (
    category === 'model' &&
    toolName === 'codex_manage' &&
    UNLOCKED_CONFIG_ACTIONS.has(String(toolArgs?.action || '').trim())
  ) {
    writeOutput({ decision: 'allow' });
    return;
  }

  // Model-side 5 tools strictly require an enabled session lock bound to this conversationId
  if (category === 'model') {
    const dataDir = resolvePluginDataDir(process.env);
    const conversationId = String(payload.conversationId || '');
    const session = conversationId
      ? readJsonSafe(getSessionFilePath(dataDir, conversationId))
      : null;

    if (!session || session.enabled !== true) {
      writeOutput({
        decision: 'deny',
        reason:
          `Tool '${toolName}' is blocked because /codex mode is not active for conversation '${conversationId || 'unknown'}'. ` +
          'Invoke /codex in a single-model master session to unlock (subagents are not permitted to invoke codex_*).',
      });
      return;
    }

    // Enforce workspace boundary on cwd and targetFiles
    const workspacePaths = Array.isArray(payload.workspacePaths)
      ? payload.workspacePaths.filter((p) => typeof p === 'string' && p.trim())
      : [];

    if (workspacePaths.length > 0) {
      const baseCwd =
        (typeof payload.cwd === 'string' && payload.cwd.trim()) || workspacePaths[0];
      const candidates = collectCandidatePaths(toolArgs, baseCwd);

      for (const candidate of candidates) {
        if (candidate.raw.includes('\0') || !isPathInsideWorkspace(candidate.resolved, workspacePaths)) {
          writeOutput({
            decision: 'deny',
            reason:
              `Path boundary violation in '${toolName}': '${candidate.raw}' resolves outside allowed workspacePaths.`,
          });
          return;
        }
      }
    }
  }

  writeOutput({ decision: 'allow' });
}

main().catch((err) => {
  process.stderr.write(`[codex-orchestrator:pre-guard] ${err?.message || err}\n`);
  writeOutput({
    decision: 'deny',
    reason: 'Internal error in codex-orchestrator pre-guard hook.',
  });
});
