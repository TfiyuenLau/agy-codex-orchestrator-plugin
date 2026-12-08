import fs from 'node:fs';
import {
  detectClientSurface,
  formatAgyModelBadge,
  formatModelHumanName,
  readLastModelFromTranscript,
  syncAgySubagentsState,
} from '../agy-subagents.mjs';
import { createStateStore } from '../state-store.mjs';
import {
  getLastToolMarkerPath,
  getSessionFilePath,
  readActiveJobsList,
  readJsonSafe,
  readStdinJson,
  readTurnEventsMarker,
  resolvePluginDataDir,
  withTurnEventsLock,
  writeOutput,
} from './common.mjs';

const COMPLETION_TOOLS = new Set(['codex_run', 'codex_review', 'codex_collect']);
const NEW_JOB_TOOLS = new Set(['codex_dispatch', 'codex_run', 'codex_review']);
const REJECTED_STATUSES = new Set(['busy', 'not_found', 'rate_limited']);

function isRunning(job) {
  return job?.status === 'running' || job?.status === 'queued';
}

function formatElapsed(job) {
  const started = typeof job.startedAt === 'number' ? job.startedAt : Date.parse(job.startedAt);
  const seconds = isRunning(job) && Number.isFinite(started)
    ? (Date.now() - started) / 1000
    : Number(job.elapsedSec) || 0;
  return `${Math.max(0, Math.round(seconds))}s`;
}

function inlineText(value) {
  return String(value).replace(/\s+/g, ' ').replace(/[\\`*_\[\]<>]/g, '\\$&');
}

function codexModel(job) {
  const model = inlineText(job.resolvedModel || job.model || job.requestedModel || 'model pending');
  return `${model}${job.effort ? ` (${inlineText(job.effort)})` : ''}`;
}

function cacheRate({ hitRate, inputTokens, cachedInputTokens }) {
  const rate = hitRate ?? (inputTokens > 0 ? (Number(cachedInputTokens) || 0) / inputTokens : null);
  return Number.isFinite(rate) ? `${Math.round(Math.max(0, Math.min(1, rate)) * 100)}%` : 'n/a';
}

function formatJobBlock(job) {
  const label = inlineText(job.scopeKey || job.jobId);
  const family = job.family === 'agy' ? 'AGY' : 'CODEX';
  const model = job.family === 'agy'
    ? inlineText(formatAgyModelBadge(job.requestedModel, job.resolvedModel).text)
    : codexModel(job);
  const fallback = job.fallbackApplied ? ' [FALLBACK]' : '';
  const phase = inlineText(job.phase || job.status);
  const lines = [`[${family}] **${label}** · ${model}${fallback} · ${phase} (${formatElapsed(job)})`];
  if (job.objective) lines.push(`- Objective: ${inlineText(job.objective).slice(0, 140)}`);
  if (job.liveUsage) {
    const { inputTokens, outputTokens } = job.liveUsage;
    lines.push(`- In ${Number(inputTokens) || 0} · ${cacheRate(job.liveUsage)} cache · Out ${Number(outputTokens) || 0}`);
  }
  const thinking = Array.isArray(job.reasoningLines) ? job.reasoningLines.filter(Boolean).slice(-2) : [];
  if (thinking.length) {
    lines.push('- Thinking:', ...thinking.map((line) => `  - ${inlineText(line).slice(0, 120)}`));
  } else if (job.liveActivity) {
    lines.push(`- Activity: ${inlineText(job.liveActivity).slice(0, 100)}`);
  }
  const steps = Array.isArray(job.timeline) ? job.timeline.filter(Boolean).slice(-4) : [];
  if (steps.length) lines.push('- Recent steps:', ...steps.map((step) => `  - ${inlineText(step).slice(0, 100)}`));
  return lines.join('\n');
}

function findCodexEventJobs(events, jobs, metrics, conversationId) {
  const byId = new Map(jobs.filter((job) => job.jobId).map((job) => [job.jobId, job]));
  for (const metric of metrics) {
    if (metric?.jobId && metric.family !== 'agy') {
      byId.set(metric.jobId, { ...byId.get(metric.jobId), ...metric });
    }
  }
  const startedAt = (job) => (typeof job.startedAt === 'number' ? job.startedAt : Date.parse(job.startedAt))
    || job.finishedAt || job.timestamp || Date.parse(job.updatedAt) || 0;
  const candidates = [...byId.values()].reverse().sort((a, b) => startedAt(b) - startedAt(a));
  // Match newer calls first when hook responses omit job IDs and a scope is dispatched twice.
  // A collect can refer to a job created by an earlier event in this same turn.
  const assigned = new Set(events.filter((event) => NEW_JOB_TOOLS.has(event.toolName))
    .map((event) => event.resultJobId || event.jobId).filter(Boolean));
  return [...events].reverse().map((event) => {
    if (!NEW_JOB_TOOLS.has(event.toolName) && event.toolName !== 'codex_collect') return null;
    const id = event.resultJobId || event.jobId;
    if (id) return byId.get(id) || null;
    if (event.error || REJECTED_STATUSES.has(event.resultStatus)) return null;
    const scope = event.scopeKey || (event.toolName === 'codex_review' ? 'code-review' : null);
    if (!scope) return null;
    const matches = (job) => job.scopeKey === scope
      && (!NEW_JOB_TOOLS.has(event.toolName) || !assigned.has(job.jobId));
    const job = candidates.find((job) => matches(job) && job.conversationId === (event.jobConversationId || conversationId))
      || candidates.find((job) => matches(job) && (!job.conversationId || (!event.jobConversationId && job.conversationId === 'default')));
    if (job && NEW_JOB_TOOLS.has(event.toolName)) assigned.add(job.jobId);
    return job || null;
  }).reverse();
}

function buildInlineMarkdown(marker, jobs, agy, metrics, { conversationId, displayName, clientSurface }) {
  const events = marker.events.filter(Boolean);
  const eventJobs = findCodexEventJobs(events, jobs, metrics, conversationId);
  const allocations = [];
  const summaries = [];
  const completedIds = new Set();
  let polling = false;

  for (const [index, event] of events.entries()) {
    const job = eventJobs[index];
    if (event.toolName === 'invoke_subagent') {
      const record = agy.allRecords.find((record) =>
        (event.toolCallId && record.toolCallId === event.toolCallId)
        || (event.childConversationId && record.childConversationId === event.childConversationId)
        || (event.jobId && record.jobId === event.jobId),
      ) || event;
      const badge = formatAgyModelBadge(record.requestedModel, record.resolvedModel);
      const role = inlineText(record.cleanRole || record.role || record.typeName || 'Subagent');
      const fallback = record.fallbackApplied ? ' [FALLBACK]' : '';
      allocations.push(`- [AGY] ${role} · ${inlineText(badge.text)}${fallback}${event.error ? ' · failed to start' : ''}`);
    } else if (event.toolName === 'codex_dispatch' && !event.error && (job || !REJECTED_STATUSES.has(event.resultStatus))) {
      const scope = inlineText(job?.scopeKey || event.scopeKey || event.jobId || 'worker');
      allocations.push(`- [CODEX] ${scope} · ${codexModel(job || event)}${job?.fallbackApplied ? ' [FALLBACK]' : ''}`);
    } else if (COMPLETION_TOOLS.has(event.toolName) && job && !event.error) {
      if (isRunning(job)) {
        polling = true;
      } else if (!completedIds.has(job.jobId)) {
        completedIds.add(job.jobId);
        const label = inlineText(job.scopeKey || job.jobId);
        const fallback = job.fallbackApplied ? ' [FALLBACK]' : '';
        const cache = cacheRate({ ...job.liveUsage, ...job });
        summaries.push(`[CODEX] **${label}** · ${codexModel(job)}${fallback} · ${inlineText(job.status)} · ${formatElapsed(job)} · ${cache} cache`);
      }
    } else if (event.toolName === 'codex_manage' && event.action) {
      const target = inlineText(event.jobId || event.scopeKey || 'session');
      summaries.push(`**Codex ${inlineText(event.action)}** · ${target}${event.error ? ` · error: ${inlineText(event.error)}` : ' completed'}.`);
    } else if (NEW_JOB_TOOLS.has(event.toolName) || event.toolName === 'codex_collect') {
      if (event.error || REJECTED_STATUSES.has(event.resultStatus)) {
        const label = inlineText(event.scopeKey || event.jobId || 'worker');
        summaries.push(`[CODEX] **${label}** · ${inlineText(event.error || event.resultStatus)}`);
      }
    }
  }

  const blocks = [];
  if (allocations.length) {
    blocks.push([
      '**Model Allocation Receipt**',
      ...(displayName ? [`Superagent: ${inlineText(displayName)}`] : []),
      '',
      ...allocations,
    ].join('\n'));
  }
  blocks.push(...summaries);

  const pending = jobs.filter((job) => job.worktreePath && job.worktreeStatus === 'pending_review');
  if (pending.length) {
    const names = pending.map((job) => inlineText(job.scopeKey || job.jobId)).join(', ');
    blocks.push(`**Codex Worktree Ready** · ${names} awaiting review or merge.`);
  }

  if (polling && !allocations.length && clientSurface === 'cli') {
    blocks.push(...[...jobs, ...agy.activeJobs].filter(isRunning).map(formatJobBlock));
  }
  return blocks.join('\n\n');
}

async function main() {
  const payload = await readStdinJson();
  const conversationId = String(payload.conversationId || '');
  if (!conversationId) {
    writeOutput({});
    return;
  }

  const dataDir = resolvePluginDataDir(process.env);
  const markerPath = getLastToolMarkerPath(dataDir, conversationId);
  if (!fs.existsSync(markerPath)) {
    writeOutput({});
    return;
  }

  const snapshot = await withTurnEventsLock(dataDir, conversationId, () => {
    const marker = readTurnEventsMarker(dataDir, conversationId);
    if (!marker) return null;
    fs.unlinkSync(markerPath);
    const session = readJsonSafe(getSessionFilePath(dataDir, conversationId));
    if (session?.enabled !== true) return null;
    return { marker, session, agy: syncAgySubagentsState(dataDir, { conversationId }) };
  });
  if (!snapshot) {
    writeOutput({});
    return;
  }

  const { marker, session, agy } = snapshot;
  const detected = detectClientSurface(payload);
  const clientSurface = [detected, marker.clientSurface, session.clientSurface]
    .find((surface) => surface === 'cli' || surface === 'ide') || 'unknown';
  const displayName = formatModelHumanName(
    readLastModelFromTranscript(payload.transcriptPath || marker.transcriptPath || session.transcriptPath)
    || session.superagentModel || session.modelName,
  );
  const store = createStateStore(dataDir);
  const jobs = readActiveJobsList(dataDir, conversationId);
  const otherConversations = new Set(marker.events.filter(Boolean)
    .filter((event) => event.kind === 'codex')
    .map((event) => event.jobConversationId || 'default'));
  const executionJobs = jobs.concat(store.getActiveJobs().filter((job) =>
    job?.conversationId !== conversationId && otherConversations.has(job?.conversationId),
  ));
  const markdown = buildInlineMarkdown(marker, executionJobs, agy, store.readMetrics(), {
    conversationId, displayName, clientSurface,
  });
  writeOutput(markdown ? {
    injectSteps: [{ systemMessage: { systemMessage: '', metadata: { user_markdown: markdown } } }],
  } : {});
}

main().catch((err) => {
  process.stderr.write(`[codex-orchestrator:post-invocation] ${err?.message || err}\n`);
  writeOutput({});
});
