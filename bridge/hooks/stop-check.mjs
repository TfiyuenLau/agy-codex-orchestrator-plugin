import {
  getSessionFilePath,
  readActiveJobsList,
  readJsonSafe,
  readStdinJson,
  resolvePluginDataDir,
  writeOutput,
} from './common.mjs';

async function main() {
  const payload = await readStdinJson();

  // Fast exit unless normal completion without prior Stop continuation
  if (payload.terminationReason !== 'NO_TOOL_CALL' || payload.continuationActive === true) {
    writeOutput({});
    return;
  }

  const conversationId = String(payload.conversationId || '');
  if (!conversationId) {
    writeOutput({});
    return;
  }

  const dataDir = resolvePluginDataDir(process.env);
  const session = readJsonSafe(getSessionFilePath(dataDir, conversationId));
  if (!session || session.enabled !== true) {
    writeOutput({});
    return;
  }

  const jobs = readActiveJobsList(dataDir, conversationId);
  if (jobs.length === 0) {
    writeOutput({});
    return;
  }

  const pending = jobs.filter((job) => {
    if (!job || typeof job !== 'object') return false;
    if (job.status === 'running' || job.status === 'queued') {
      return true;
    }
    if (job.collected === false && job.status && job.status !== 'canceled') {
      return true;
    }
    if (job.worktreePath && job.worktreeStatus === 'pending_review') {
      return true;
    }
    return false;
  });

  if (pending.length === 0) {
    writeOutput({});
    return;
  }

  const summary = pending
    .map((j) => {
      const state =
        j.worktreePath && j.worktreeStatus === 'pending_review' && j.status !== 'running'
          ? 'pending_worktree_review'
          : j.status;
      return `${j.jobId} (${j.scopeKey || 'default'}: ${state})`;
    })
    .join(', ');

  writeOutput({
    decision: 'continue',
    reason:
      `Unfinished Codex orchestration work detected for this conversation: ${summary}. ` +
      'Call codex_collect to gather results or codex_manage (merge_worktree / discard_worktree / cancel) before ending the turn.',
  });
}

main().catch((err) => {
  process.stderr.write(`[codex-orchestrator:stop-check] ${err?.message || err}\n`);
  writeOutput({});
});
