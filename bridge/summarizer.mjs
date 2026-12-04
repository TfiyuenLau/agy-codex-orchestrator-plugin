import fs from 'node:fs';
import path from 'node:path';
import { toFileUri } from './platform.mjs';
import { sanitizeId } from './state-store.mjs';

function truncateText(text, maxLen) {
  if (!text) return '';
  const str = String(text);
  if (str.length <= maxLen) return str;
  if (maxLen <= 3) return str.slice(0, Math.max(0, maxLen));
  return `${str.slice(0, maxLen - 3)}...`;
}

function timelineEvent(event) {
  if (/output[_.\/-]?delta/i.test(event?.type ?? '')) return '';
  const item = event?.item ?? event?.params?.item ?? event;
  switch (item?.type) {
    case 'command_execution':
    case 'commandExecution':
      return item.command ? `Command: ${item.command}` : 'Ran a command';
    case 'file_change':
    case 'fileChange': {
      const files = item.changes?.map((change) => change.path).filter(Boolean);
      return files?.length ? `Edited ${files.join(', ')}` : 'Edited files';
    }
    case 'verify_result':
      return `Verification ${item.skipped ? 'skipped' : item.passed ? 'passed' : 'failed'}${item.command ? `: ${item.command}` : ''}`;
    case 'no_op_nudge':
      return 'Retried after the initial turn made no changes';
    case 'error':
      return `Error: ${item.message ?? item.error?.message ?? item.params?.message ?? item.params?.error?.message ?? 'Unknown error'}`;
    default:
      return '';
  }
}

/**
 * Offloads full raw execution event logs and unified diffs to `$PLUGIN_DATA/runs/`.
 *
 * @param {string} runsDir
 * @param {string} jobId
 */
export function createLogOffloader(runsDir, jobId) {
  fs.mkdirSync(runsDir, { recursive: true });
  const safeId = sanitizeId(jobId);
  const logPath = path.join(runsDir, `${safeId}.log`);
  const diffPath = path.join(runsDir, `${safeId}.diff`);
  const reportPath = path.join(runsDir, `${safeId}.md`);
  const logUri = toFileUri(logPath);
  const diffUri = toFileUri(diffPath);
  const reportUri = toFileUri(reportPath);
  const timeline = new Set();

  let closed = false;

  // Initialize log file so fileView links resolve immediately even before first event
  if (!fs.existsSync(logPath)) {
    fs.writeFileSync(logPath, '', 'utf8');
  }

  function appendEvent(event) {
    if (closed) return;
    const ts = new Date().toISOString();
    const payload =
      typeof event === 'string'
        ? event
        : JSON.stringify(event);
    fs.appendFileSync(logPath, `[${ts}] ${payload}\n`, 'utf8');
    if (timeline.size < 80) {
      const entry = truncateText(timelineEvent(event).replace(/\s+/g, ' ').trim(), 200);
      if (entry) timeline.add(entry);
    }
  }

  function writeDiff(diffText) {
    fs.writeFileSync(diffPath, diffText ? String(diffText) : '', 'utf8');
  }

  function writeReport(markdown) {
    fs.writeFileSync(reportPath, markdown, 'utf8');
  }

  function close() {
    closed = true;
  }

  return {
    logPath,
    diffPath,
    logUri,
    diffUri,
    reportPath,
    reportUri,
    appendEvent,
    writeDiff,
    writeReport,
    getTimeline: () => [...timeline],
    close,
  };
}

export function buildReadableRunReport({
  jobId = '',
  status = 'completed',
  model = null,
  effort = null,
  elapsedSec = 0,
  usage = {},
  hitRate = null,
  objective = '',
  summary = '',
  filesChanged = [],
  diffStat = '',
  verification = null,
  timeline = [],
  logPath = null,
  diffPath = null,
} = {}) {
  const escape = (value) => String(value).replace(/[\\`*_\[\]<>|]/g, '\\$&');
  const block = (value) => String(value).trim().split(/\r?\n/).map((line) => `    ${line}`).join('\n');
  const result = verification?.skipped ? 'Skipped' : verification?.passed ? 'Passed' : 'Failed';
  return [
    '# Codex Run Report',
    '',
    '| Field | Value |',
    '| --- | --- |',
    `| Job | ${escape(jobId)} |`,
    `| Status | ${escape(status)} |`,
    `| Model | ${escape(model || 'CLI default')} |`,
    `| Effort | ${escape(effort || 'CLI default')} |`,
    `| Duration | ${elapsedSec} s |`,
    `| Input tokens | ${usage.inputTokens ?? 0} |`,
    `| Cached input tokens | ${usage.cachedInputTokens ?? 0} |`,
    `| Output tokens | ${usage.outputTokens ?? 0} |`,
    `| Cache hit | ${hitRate == null ? 'Unavailable' : `${(hitRate * 100).toFixed(1)}%`} |`,
    '',
    '## Objective & Summary',
    '',
    objective || 'No objective provided.',
    '',
    summary || 'No summary available.',
    '',
    '## Files Changed & Diff Stat',
    '',
    ...(filesChanged.length ? filesChanged.map((file) => `- ${escape(file)}`) : ['No files changed.']),
    ...(diffStat ? ['', block(diffStat)] : []),
    '',
    '## Verification',
    '',
    verification ? `**${result}**${verification.exitCode == null ? '' : ` (exit ${verification.exitCode})`}` : 'No verification result.',
    ...(verification?.command ? ['', block(verification.command)] : []),
    ...(verification?.output?.trim() ? ['', block(truncateText(verification.output.trim(), 2000))] : []),
    '',
    '## Execution Timeline',
    '',
    ...(timeline.length ? timeline.map((entry) => `- ${escape(entry)}`) : ['No timeline events recorded.']),
    '',
    '## Raw Log & Diff',
    '',
    `- Log: ${logPath ? escape(logPath) : 'Unavailable'}`,
    `- Diff: ${diffPath ? escape(diffPath) : 'Unavailable'}`,
    '',
  ].join('\n');
}

/**
 * Formats an ultra-compact running job heartbeat (~150B, hard-capped <= 240 chars).
 * Returns a compact JSON string so it can be embedded directly in MCP text content
 * or parsed by structured callers.
 *
 * @param {{
 *   jobId: string,
 *   scopeKey?: string,
 *   status?: string,
 *   phase?: string,
 *   liveActivity?: string,
 *   elapsedSec?: number,
 * }} params
 * @returns {string}
 */
export function formatHeartbeat({
  jobId = '',
  scopeKey = '',
  status = 'running',
  phase = 'executing',
  liveActivity = '',
  elapsedSec = 0,
} = {}) {
  const MAX_HEARTBEAT_CHARS = 240;
  const elapsed = Number.isFinite(Number(elapsedSec)) ? Math.max(0, Math.round(Number(elapsedSec))) : 0;

  const base = {
    jobId: truncateText(jobId, 40),
    scopeKey: truncateText(scopeKey, 36),
    status: truncateText(status, 20),
    phase: truncateText(phase, 24),
    elapsedSec: elapsed,
  };

  const cleanActivity = String(liveActivity || '').replace(/\s+/g, ' ').trim();
  if (cleanActivity) {
    base.liveActivity = truncateText(cleanActivity, 80);
  }

  let serialized = JSON.stringify(base);
  if (serialized.length <= MAX_HEARTBEAT_CHARS) {
    return serialized;
  }

  // Progressively trim liveActivity first
  if (base.liveActivity) {
    const excess = serialized.length - MAX_HEARTBEAT_CHARS;
    const nextLen = base.liveActivity.length - excess - 4;
    if (nextLen > 8) {
      base.liveActivity = truncateText(base.liveActivity, nextLen);
    } else {
      delete base.liveActivity;
    }
    serialized = JSON.stringify(base);
  }

  if (serialized.length <= MAX_HEARTBEAT_CHARS) {
    return serialized;
  }

  // Shrink scopeKey / jobId / phase if still over cap
  base.scopeKey = truncateText(base.scopeKey, 20);
  base.jobId = truncateText(base.jobId, 24);
  base.phase = truncateText(base.phase, 16);
  serialized = JSON.stringify(base);

  if (serialized.length <= MAX_HEARTBEAT_CHARS) {
    return serialized;
  }

  // Absolute hard cap fallback
  const minimal = {
    jobId: truncateText(jobId, 16),
    status: truncateText(status, 12),
    elapsedSec: elapsed,
  };
  return JSON.stringify(minimal).slice(0, MAX_HEARTBEAT_CHARS);
}

/**
 * Builds the Unified Execution Receipt strictly guaranteed to serialize to
 * `<= maxChars` (default 3500) even when given huge diffs, logs, or file lists.
 *
 * @param {{
 *   jobId: string,
 *   threadId?: string | null,
 *   status: string,
 *   summary?: string,
 *   filesChanged?: string[],
 *   diffStat?: string,
 *   verification?: object | string | null,
 *   blockers?: Array<object | string> | null,
 *   escalation?: string | null,
 *   logPath?: string | null,
 *   diffPath?: string | null,
 *   logUri?: string | null,
 *   diffUri?: string | null,
 *   reportPath?: string | null,
 *   reportUri?: string | null,
 *   quotaPressure?: 'normal' | 'low' | 'critical' | null,
 *   quotaAdvisory?: string | null,
 *   worktreePath?: string | null,
 *   mode?: 'execute' | 'review',
 *   maxChars?: number,
 * }} params
 * @returns {object}
 */
export function buildExecutionReceipt({
  jobId = '',
  threadId = null,
  status = 'completed',
  summary = '',
  filesChanged = [],
  diffStat = '',
  verification = null,
  blockers = null,
  escalation = null,
  logPath = null,
  diffPath = null,
  logUri = null,
  diffUri = null,
  reportPath = null,
  reportUri = null,
  quotaPressure = null,
  quotaAdvisory = null,
  worktreePath = null,
  mode = 'execute',
  maxChars = 3500,
} = {}) {
  const limit = Number.isFinite(Number(maxChars)) && Number(maxChars) >= 256
    ? Math.floor(Number(maxChars))
    : 3500;

  const normalizedFiles = Array.isArray(filesChanged)
    ? filesChanged.map((f) => String(f))
    : [];

  const normalizedBlockers = Array.isArray(blockers)
    ? blockers.filter(Boolean).map((b) =>
      typeof b === 'string'
        ? truncateText(b, 240)
        : {
          category: truncateText(b.category || 'GENERAL', 48),
          reason: truncateText(b.reason || '', 240),
        })
    : blockers
      ? [typeof blockers === 'string' ? truncateText(blockers, 240) : blockers]
      : [];

  let normalizedVerification = null;
  if (verification && typeof verification === 'object') {
    normalizedVerification = {
      command: verification.command ? truncateText(verification.command, 160) : undefined,
      passed: verification.passed,
      exitCode: verification.exitCode,
      output: verification.output ? truncateText(verification.output, 600) : undefined,
    };
    // Strip undefined keys for compactness
    for (const k of Object.keys(normalizedVerification)) {
      if (normalizedVerification[k] === undefined) delete normalizedVerification[k];
    }
  } else if (typeof verification === 'string' && verification.trim()) {
    normalizedVerification = truncateText(verification.trim(), 500);
  }

  const receipt = {
    jobId: String(jobId),
    threadId: threadId ?? null,
    status: String(status),
    summary: truncateText(String(summary || '').trim(), mode === 'review' ? 2400 : 900),
    filesChanged: normalizedFiles.slice(0, 40),
    filesChangedCount: normalizedFiles.length,
    diffStat: truncateText(String(diffStat || '').trim(), 800),
    verification: normalizedVerification,
    blockers: normalizedBlockers,
    escalation: escalation ?? null,
    logPath: logPath ?? null,
    diffPath: diffPath ?? null,
    ...(logUri ? { logUri } : {}),
    ...(diffUri ? { diffUri } : {}),
    ...(reportPath ? { reportPath } : {}),
    ...(reportUri ? { reportUri } : {}),
    ...(quotaPressure === 'low' || quotaPressure === 'critical'
      ? { quotaPressure, quotaAdvisory: truncateText(quotaAdvisory, 200) }
      : {}),
    worktreePath: worktreePath ?? null,
    truncated: false,
  };

  if (normalizedFiles.length > 40) {
    receipt.truncated = true;
  }

  const fits = () => JSON.stringify(receipt).length <= limit;
  if (fits()) return receipt;

  receipt.truncated = true;

  // Step 1: Trim verification output
  if (receipt.verification && typeof receipt.verification === 'object' && receipt.verification.output) {
    receipt.verification.output = truncateText(receipt.verification.output, 200);
    if (fits()) return receipt;
    delete receipt.verification.output;
    if (fits()) return receipt;
  } else if (typeof receipt.verification === 'string') {
    receipt.verification = truncateText(receipt.verification, 160);
    if (fits()) return receipt;
  }

  // Step 2: Trim diffStat progressively
  for (const cap of [400, 200, 80, 0]) {
    if (fits()) return receipt;
    receipt.diffStat = cap > 0 ? truncateText(receipt.diffStat, cap) : '';
  }

  // Step 3: Trim filesChanged list
  for (const cap of [20, 10, 5, 0]) {
    if (fits()) return receipt;
    receipt.filesChanged = normalizedFiles.slice(0, cap);
  }

  // Step 4: Trim summary progressively
  const summaryCaps = mode === 'review' ? [1800, 1200, 600, 240, 80] : [500, 250, 120, 40];
  for (const cap of summaryCaps) {
    if (fits()) return receipt;
    receipt.summary = truncateText(receipt.summary, cap);
  }

  // Step 5: Trim blockers if massive
  if (!fits() && receipt.blockers.length > 0) {
    receipt.blockers = receipt.blockers.slice(0, 2).map((b) =>
      typeof b === 'string'
        ? truncateText(b, 80)
        : { category: truncateText(b.category || 'GENERAL', 32), reason: truncateText(b.reason || '', 80) },
    );
  }

  // Step 6: Guaranteed hard bound (strip optional secondary text if still over limit)
  if (!fits()) {
    receipt.summary = '';
    receipt.diffStat = '';
    receipt.verification = receipt.verification && typeof receipt.verification === 'object'
      ? { passed: receipt.verification.passed, exitCode: receipt.verification.exitCode }
      : null;
  }

  if (!fits()) {
    receipt.blockers = [];
    receipt.filesChanged = [];
  }
  if (!fits()) {
    receipt.threadId = null;
    receipt.verification = null;
    receipt.escalation = null;
    receipt.logPath = null;
    receipt.diffPath = null;
    receipt.worktreePath = null;
  }
  if (!fits()) {
    delete receipt.logUri;
    delete receipt.diffUri;
  }
  if (!fits()) {
    delete receipt.reportPath;
  }
  if (!fits()) {
    delete receipt.reportUri;
  }
  if (!fits()) {
    receipt.jobId = '';
    receipt.status = '';
  }
  if (!fits() && receipt.quotaAdvisory) {
    receipt.quotaAdvisory = '';
  }

  return receipt;
}
