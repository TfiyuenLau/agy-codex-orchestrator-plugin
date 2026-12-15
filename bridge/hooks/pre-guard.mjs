import path from 'node:path';
import { isPathInsideWorkspace } from '../platform.mjs';
import {
  extractCodexToolCall,
  extractSubagentToolCall,
  getSessionFilePath,
  readJsonSafe,
  readStdinJson,
  resolvePluginDataDir,
  withTurnEventsLock,
  writeAtomicJsonSync,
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

async function prepareSubagent(payload, { id, args }) {
  const allow = { decision: 'allow' };
  if (!payload.conversationId) return allow;
  const conversationId = String(payload.conversationId);
  const dataDir = resolvePluginDataDir(process.env);
  const sessionPath = getSessionFilePath(dataDir, conversationId);
  if (readJsonSafe(sessionPath)?.enabled !== true) return allow;

  const {
    detectClientSurface,
    extractAgyObjective,
    formatRoleWithModelPrefix,
    readLastModelFromTranscript,
    upsertAgySubagent,
  } = await import('../agy-subagents.mjs');
  return withTurnEventsLock(dataDir, conversationId, () => {
    const session = readJsonSafe(sessionPath);
    if (session?.enabled !== true) return allow;
    const parentModel = readLastModelFromTranscript(payload.transcriptPath)
      || session.superagentModel
      || (payload.modelName && !/^auto$/i.test(payload.modelName) ? payload.modelName : null);
    const transcriptPath = payload.transcriptPath || session.transcriptPath || null;
    const detected = detectClientSurface(payload);
    const clientSurface = detected === 'unknown' ? session.clientSurface || detected : detected;
    if (session.superagentModel !== parentModel || session.transcriptPath !== transcriptPath
      || session.clientSurface !== clientSurface) {
      writeAtomicJsonSync(sessionPath, {
        ...session, superagentModel: parentModel, transcriptPath, clientSurface, updatedAt: Date.now(),
      });
    }

    const requestedTier = String(args.Model || args.model || 'inherit').trim().toLowerCase() || 'inherit';
    const formatted = formatRoleWithModelPrefix(args.Role || args.role || args.TypeName || 'Subagent', requestedTier, parentModel);
    upsertAgySubagent(dataDir, conversationId, {
      toolCallId: id,
      role: formatted.role,
      cleanRole: formatted.cleanRole,
      typeName: args.TypeName || args.typeName || null,
      requestedModel: requestedTier,
      resolvedModel: requestedTier === 'inherit' ? parentModel : null,
      objective: extractAgyObjective(args.Prompt || args.prompt, formatted.cleanRole),
      parentTranscriptPath: payload.transcriptPath || null,
      status: 'running',
      phase: 'starting',
      liveActivity: 'Starting AGY subagent',
      startedAtMs: Date.now(),
    });
    return formatted.changed ? { ...allow, overwrite: { Role: formatted.role } } : allow;
  });
}

async function main() {
  const payload = await readStdinJson();
  const subagentCall = extractSubagentToolCall(payload);
  if (subagentCall) {
    writeOutput(await prepareSubagent(payload, subagentCall));
    return;
  }
  const { isCodexPluginTool, toolName, toolArgs, category } = extractCodexToolCall(payload);

  // Fast exit for all non-codex tools
  if (!isCodexPluginTool) {
    writeOutput({ decision: 'allow' });
    return;
  }

  // UI & App-only tools are ALWAYS allowed regardless of /agy-orch session lock
  if (category === 'ui') {
    writeOutput({ decision: 'allow' });
    return;
  }

  // Allow read-only status & global config actions via /agy-orch-config even when /agy-orch execution lock is off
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
          `Tool '${toolName}' is blocked because /agy-orch mode is not active for conversation '${conversationId || 'unknown'}'. ` +
          'Invoke /agy-orch (alias /codex) in a single-model master session to unlock (subagents are not permitted to invoke codex_*).',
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
