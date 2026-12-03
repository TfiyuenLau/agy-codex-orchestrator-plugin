import fs from 'node:fs';
import {
  getLastToolMarkerPath,
  getSessionFilePath,
  readActiveJobsList,
  readJsonSafe,
  readStdinJson,
  resolvePluginDataDir,
  writeOutput,
} from './common.mjs';

const PROGRESS_TOOLS = new Set([
  'codex_dispatch',
  'codex_run',
  'codex_collect',
  'codex_manage',
  'codex_review',
]);

function formatElapsed(job) {
  if (typeof job.elapsedSec === 'number' && Number.isFinite(job.elapsedSec)) {
    return `${Math.max(0, Math.round(job.elapsedSec))}s`;
  }
  const startedMs =
    typeof job.startedAt === 'number'
      ? job.startedAt
      : job.startedAt
        ? Date.parse(job.startedAt)
        : NaN;
  if (Number.isFinite(startedMs)) {
    return `${Math.max(0, Math.round((Date.now() - startedMs) / 1000))}s`;
  }
  return '0s';
}

function buildInlineMarkdown(marker, jobs) {
  const running = jobs.filter((j) => j.status === 'running' || j.status === 'queued');
  const pendingWorktrees = jobs.filter(
    (j) => j.worktreePath && j.worktreeStatus === 'pending_review'
  );

  if (running.length > 0) {
    const lines = running.slice(0, 2).map((job) => {
      const label = job.scopeKey || job.jobId;
      const phase = job.phase || job.status || 'running';
      const elapsed = formatElapsed(job);
      const activity = job.liveActivity ? ` · ${String(job.liveActivity).slice(0, 80)}` : '';
      return `**Codex Worker \`${label}\`** · \`${phase}\` (${elapsed})${activity}`;
    });
    const suffix =
      pendingWorktrees.length > 0
        ? ` · ${pendingWorktrees.length} pending worktree(s)`
        : '';
    return `${lines.join('\n')}${suffix} — open **Codex** in the side pane for live log & diff.`;
  }

  if (pendingWorktrees.length > 0) {
    const names = pendingWorktrees
      .slice(0, 2)
      .map((j) => `\`${j.scopeKey || j.jobId}\``)
      .join(', ');
    return `**Codex Worktree Ready** · ${names} awaiting review/merge — open **Codex** in the side pane to inspect diff & log.`;
  }

  if (marker.toolName === 'codex_manage' && marker.action) {
    const target = marker.jobId || marker.scopeKey || 'session';
    return `**Codex \`${marker.action}\`** · \`${target}\`${marker.error ? ` (error: ${marker.error})` : ' completed'}.`;
  }

  if (marker.toolName === 'codex_dispatch' || marker.toolName === 'codex_run') {
    const label = marker.scopeKey || marker.jobId || 'worker';
    return `**Codex Worker \`${label}\`** · dispatched — open **Codex** in the side pane for live progress.`;
  }

  return null;
}

async function main() {
  const payload = await readStdinJson();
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

  const markerPath = getLastToolMarkerPath(dataDir, conversationId);
  const marker = readJsonSafe(markerPath);
  if (!marker) {
    writeOutput({});
    return;
  }

  // Clear marker immediately so the inline status never repeats on subsequent turns
  try {
    fs.unlinkSync(markerPath);
  } catch {
    // ignore unlink failure
  }

  if (!PROGRESS_TOOLS.has(marker.toolName)) {
    writeOutput({});
    return;
  }

  const jobs = readActiveJobsList(dataDir, conversationId);
  const markdown = buildInlineMarkdown(marker, jobs);
  if (!markdown) {
    writeOutput({});
    return;
  }

  writeOutput({
    injectSteps: [
      {
        systemMessage: {
          systemMessage: '',
          metadata: {
            user_markdown: markdown,
          },
        },
      },
    ],
  });
}

main().catch((err) => {
  process.stderr.write(`[codex-orchestrator:post-invocation] ${err?.message || err}\n`);
  writeOutput({});
});
