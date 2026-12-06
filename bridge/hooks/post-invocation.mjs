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

function formatCompactTokens(usage) {
  if (!usage || typeof usage !== 'object') return '';
  const inp = Number(usage.inputTokens) || 0;
  const cached = Number(usage.cachedInputTokens) || 0;
  const out = Number(usage.outputTokens) || 0;
  if (inp <= 0 && out <= 0) return '';
  const fmt = (n) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `${(n / 1_000).toFixed(1)}k` : String(n));
  const hit = inp > 0 ? ` · ${Math.round((cached / inp) * 100)}% cache` : '';
  return `In ${fmt(inp)}${hit} · Out ${fmt(out)}`;
}

function formatJobBlock(job) {
  const label = job.scopeKey || job.jobId;
  const phase = job.phase || job.status || 'running';
  const elapsed = formatElapsed(job);
  const modelPart = job.model
    ? ` · \`${job.model}${job.effort ? ` (${job.effort})` : ''}\``
    : '';
  const tokenPart = formatCompactTokens(job.liveUsage);
  const header = `**Codex Worker \`${label}\`**${modelPart} · \`${phase}\` (${elapsed})${tokenPart ? ` · ${tokenPart}` : ''}`;

  const lines = [header];
  if (job.objective) {
    lines.push(`- Objective: ${String(job.objective).replace(/\s+/g, ' ').trim().slice(0, 140)}`);
  }
  const latestThinking = Array.isArray(job.reasoningLines) && job.reasoningLines.length > 0
    ? job.reasoningLines[job.reasoningLines.length - 1]
    : '';
  if (latestThinking) {
    lines.push(`- Thinking: ${String(latestThinking).slice(0, 120)}`);
  } else if (job.liveActivity) {
    lines.push(`- Activity: ${String(job.liveActivity).slice(0, 100)}`);
  }
  if (Array.isArray(job.timeline) && job.timeline.length > 0) {
    const recentSteps = job.timeline.slice(-4).map((step) => `  - ${String(step).slice(0, 100)}`);
    lines.push('- Recent steps:\n' + recentSteps.join('\n'));
  }
  return lines.join('\n');
}

function buildInlineMarkdown(marker, jobs) {
  const running = jobs.filter((j) => j.status === 'running' || j.status === 'queued');
  const pendingWorktrees = jobs.filter(
    (j) => j.worktreePath && j.worktreeStatus === 'pending_review'
  );

  if (running.length > 0) {
    const blocks = running.slice(0, 2).map(formatJobBlock);
    const suffix =
      pendingWorktrees.length > 0
        ? `\n${pendingWorktrees.length} pending worktree(s) awaiting review.`
        : '';
    return `${blocks.join('\n\n')}${suffix}\n*Monitor live in IDE side pane (\`codex-orchestrator\`) or terminal (\`codex-orch watch\`).*`;
  }

  if (pendingWorktrees.length > 0) {
    const names = pendingWorktrees
      .slice(0, 2)
      .map((j) => `\`${j.scopeKey || j.jobId}\``)
      .join(', ');
    return `**Codex Worktree Ready** · ${names} awaiting review/merge — open **codex-orchestrator** in the side pane or run \`codex-orch watch\`.`;
  }

  if (marker.toolName === 'codex_manage' && marker.action) {
    const target = marker.jobId || marker.scopeKey || 'session';
    return `**Codex \`${marker.action}\`** · \`${target}\`${marker.error ? ` (error: ${marker.error})` : ' completed'}.`;
  }

  if (marker.toolName === 'codex_dispatch' || marker.toolName === 'codex_run') {
    const label = marker.scopeKey || marker.jobId || 'worker';
    return `**Codex Worker \`${label}\`** · dispatched — monitor in side pane or \`codex-orch watch\`.`;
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
