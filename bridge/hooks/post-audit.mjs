import {
  extractCodexToolCall,
  getLastToolMarkerPath,
  readStdinJson,
  resolvePluginDataDir,
  writeAtomicJsonSync,
  writeOutput,
} from './common.mjs';

async function main() {
  const payload = await readStdinJson();
  const { isCodexPluginTool, toolName, toolArgs, category } = extractCodexToolCall(payload);

  // Fast exit for non-codex or UI-only tools
  if (!isCodexPluginTool || category !== 'model') {
    writeOutput({});
    return;
  }

  const conversationId = String(payload.conversationId || '');
  if (!conversationId) {
    writeOutput({});
    return;
  }

  const dataDir = resolvePluginDataDir(process.env);
  const markerPath = getLastToolMarkerPath(dataDir, conversationId);

  writeAtomicJsonSync(markerPath, {
    conversationId,
    toolName,
    stepIdx: typeof payload.stepIdx === 'number' ? payload.stepIdx : null,
    error: payload.error || null,
    scopeKey: typeof toolArgs.scopeKey === 'string' ? toolArgs.scopeKey : null,
    jobId: typeof toolArgs.jobId === 'string' ? toolArgs.jobId : null,
    action: typeof toolArgs.action === 'string' ? toolArgs.action : null,
    timestamp: Date.now(),
  });

  writeOutput({});
}

main().catch((err) => {
  process.stderr.write(`[codex-orchestrator:post-audit] ${err?.message || err}\n`);
  writeOutput({});
});
