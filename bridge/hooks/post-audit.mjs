import {
  detectClientSurface,
  extractSubagentSpawnsFromTranscript,
  formatRoleWithModelPrefix,
  readAgySubagents,
  upsertAgySubagent,
} from '../agy-subagents.mjs';
import {
  appendTurnEventMarker,
  extractCodexToolCall,
  extractSubagentToolCall,
  getSessionFilePath,
  readJsonSafe,
  readStdinJson,
  resolvePluginDataDir,
  withTurnEventsLock,
  writeOutput,
} from './common.mjs';

function auditSubagent(dataDir, conversationId, payload, { id, args }, session) {
  const records = readAgySubagents(dataDir, conversationId);
  let record = (id && records.find((r) => r.toolCallId === id))
    || records.findLast((r) => !r.childConversationId && r.status === 'running');
  const transcriptPath = payload.transcriptPath || record?.parentTranscriptPath || session.transcriptPath;
  if (record && !record.childConversationId) {
    const boundIds = new Set(records.map((r) => r.childConversationId));
    const candidates = extractSubagentSpawnsFromTranscript(transcriptPath).filter((spawn) =>
      !boundIds.has(spawn.childConversationId)
      && (spawn.createdAtMs == null || !record.startedAtMs || spawn.createdAtMs >= record.startedAtMs),
    );
    const spawn = candidates.find((candidate) => typeof payload.stepIdx === 'number' && candidate.stepIndex === payload.stepIdx)
      || candidates.at(-1);
    if (spawn && !payload.error) {
      const { childConversationId, logPath, logUri } = spawn;
      record = upsertAgySubagent(dataDir, conversationId, {
        jobId: record.jobId, childConversationId, logPath, logUri, parentTranscriptPath: transcriptPath,
      });
    } else if (payload.error) {
      record = upsertAgySubagent(dataDir, conversationId, {
        jobId: record.jobId, status: 'failed', phase: 'failed', liveActivity: 'Subagent failed to start',
        finishedAtMs: Date.now(),
      });
    }
  }

  const requestedModel = record?.requestedModel || String(args.Model || args.model || 'inherit').trim().toLowerCase() || 'inherit';
  const formatted = record || formatRoleWithModelPrefix(
    args.Role || args.role || args.TypeName || 'Subagent', requestedModel, session.superagentModel,
  );
  return {
    kind: 'agy_subagent',
    toolName: 'invoke_subagent',
    toolCallId: id,
    jobId: record?.jobId || null,
    role: formatted.role,
    cleanRole: formatted.cleanRole,
    typeName: record?.typeName || args.TypeName || args.typeName || null,
    requestedModel,
    resolvedModel: record?.resolvedModel || null,
    childConversationId: record?.childConversationId || null,
    error: payload.error || null,
  };
}

function readCodexResult(payload) {
  const response = payload.toolResponse ?? payload.toolResult ?? payload.result;
  const result = response?.structuredContent ?? response?.content?.find?.((item) => item.type === 'text')?.text ?? response;
  if (typeof result !== 'string') return result;
  try {
    return JSON.parse(result);
  } catch {
    return null;
  }
}

async function main() {
  const payload = await readStdinJson();
  const { isCodexPluginTool, toolName, toolArgs, category } = extractCodexToolCall(payload);
  const subagentCall = extractSubagentToolCall(payload);

  if (!subagentCall && (!isCodexPluginTool || category !== 'model')) {
    writeOutput({});
    return;
  }

  const conversationId = String(payload.conversationId || '');
  if (!conversationId) {
    writeOutput({});
    return;
  }

  const dataDir = resolvePluginDataDir(process.env);
  const sessionPath = getSessionFilePath(dataDir, conversationId);
  if (subagentCall && readJsonSafe(sessionPath)?.enabled !== true) {
    writeOutput({});
    return;
  }

  await withTurnEventsLock(dataDir, conversationId, () => {
    let event;
    if (subagentCall) {
      const session = readJsonSafe(sessionPath);
      if (session?.enabled !== true) return;
      event = auditSubagent(dataDir, conversationId, payload, subagentCall, session);
    } else {
      const result = readCodexResult(payload);
      event = {
        kind: 'codex',
        toolName,
        scopeKey: typeof toolArgs.scopeKey === 'string' ? toolArgs.scopeKey : null,
        jobId: typeof toolArgs.jobId === 'string' ? toolArgs.jobId : null,
        action: typeof toolArgs.action === 'string' ? toolArgs.action : null,
        error: payload.error || result?.error || null,
        resultJobId: typeof result?.jobId === 'string' ? result.jobId : null,
        resultStatus: typeof result?.status === 'string' ? result.status : null,
        jobConversationId: typeof toolArgs.conversationId === 'string' ? toolArgs.conversationId.trim() || null : null,
        requestedModel: toolArgs.model || null,
        effort: toolArgs.effort || null,
      };
    }
    appendTurnEventMarker(dataDir, conversationId, {
      ...event,
      stepIdx: typeof payload.stepIdx === 'number' ? payload.stepIdx : null,
      timestamp: Date.now(),
    }, {
      clientSurface: detectClientSurface(payload),
      transcriptPath: payload.transcriptPath,
    });
  });

  writeOutput({});
}

main().catch((err) => {
  process.stderr.write(`[codex-orchestrator:post-audit] ${err?.message || err}\n`);
  writeOutput({});
});
