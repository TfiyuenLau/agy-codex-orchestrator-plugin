import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sanitizeId, writeAtomicJson } from './state-store.mjs';

const STALE_RUNNING_MS = 10 * 60 * 1000;
const MAX_TIMELINE_STEPS = 15;
const MAX_REASONING_LINES = 4;
const MAX_PREVIEW_CHARS = 320;
const TAIL_BYTES_PARENT = 131072;
const TAIL_BYTES_CHILD = 524288;

const MODEL_PREFIX_TAG_RE =
  /^\s*\[[^\]]*(?:flash(?:[_ -]?lite)?|pro|inherit|agy|gemini|claude|opus|sonnet|gpt|codex|neon|carbon|hydrogen|krypton|sol|terra|luna)\b[^\]]*\]/i;
const MODEL_SUFFIX_PAREN_RE = /\(\s*(?:flash(?:[_ -]?lite)?|pro|inherit)\s*\)\s*$/i;
const TRAILING_MODEL_MODIFIER_RE =
  /(?:-(?:tiered|high|medium|med|low|xhigh|max|ultra|thinking|preview|latest|exp))+$/i;

function titleWord(token) {
  if (!token) return '';
  if (/^gpt$/i.test(token)) return 'GPT';
  if (/^\d+(?:\.\d+)*$/.test(token)) return token;
  return token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
}

function stripTrailingModifiers(raw) {
  return String(raw || '').trim().replace(TRAILING_MODEL_MODIFIER_RE, '');
}

/**
 * Dynamically formats any raw model ID (e.g. `gemini-4-hydrogen-tiered-high`,
 * `gemini-4-krypton-high`, `gpt-6.2-sol`, `claude-opus-4-6`) into a clean
 * human-readable display name without a hardcoded model allowlist.
 *
 * @param {string | null | undefined} rawModelId
 * @returns {string | null}
 */
export function formatModelHumanName(rawModelId) {
  const raw = String(rawModelId || '').trim();
  if (!raw || /^auto$/i.test(raw)) return null;

  const base = stripTrailingModifiers(raw);
  if (!base) return raw;

  if (/^gpt-/i.test(base)) {
    const rest = base.slice(4);
    const parts = rest.split(/[-_\s]+/).filter(Boolean);
    if (parts.length >= 2 && /^\d+(?:\.\d+)*$/.test(parts[0])) {
      return `GPT-${parts[0]} ${parts.slice(1).map(titleWord).join(' ')}`;
    }
    return `GPT ${parts.map(titleWord).join(' ')}`.trim();
  }

  if (/^claude-/i.test(base)) {
    const parts = base.slice(7).split(/[-_\s]+/).filter(Boolean);
    const merged = [];
    for (let i = 0; i < parts.length; i += 1) {
      if (/^\d+$/.test(parts[i]) && /^\d+$/.test(parts[i + 1] || '')) {
        merged.push(`${parts[i]}.${parts[i + 1]}`);
        i += 1;
      } else {
        merged.push(titleWord(parts[i]));
      }
    }
    return `Claude ${merged.join(' ')}`.trim();
  }

  if (/^gemini-/i.test(base)) {
    const parts = base.slice(7).split(/[-_\s]+/).filter(Boolean);
    return `Gemini ${parts.map(titleWord).join(' ')}`.trim();
  }

  return base.split(/[-_\s]+/).filter(Boolean).map(titleWord).join(' ');
}

/**
 * Extracts a compact short model label suitable for UI pills and chat badges.
 * Examples: `gemini-4-hydrogen-tiered-high` -> `Hydrogen`, `gpt-6.2-sol` -> `sol 6.2`.
 *
 * @param {string | null | undefined} rawModelId
 * @returns {string | null}
 */
export function extractModelShortName(rawModelId) {
  const raw = String(rawModelId || '').trim();
  if (!raw || /^auto$/i.test(raw)) return null;

  const base = stripTrailingModifiers(raw);
  if (!base) return raw;

  if (/^gemini-/i.test(base)) {
    const parts = base.slice(7).split(/[-_\s]+/).filter(Boolean);
    const nonNumeric = parts.filter((p) => !/^\d+(?:\.\d+)*$/.test(p));
    if (nonNumeric.length > 0) {
      return nonNumeric.map(titleWord).join(' ');
    }
    return `Gemini ${parts.join(' ')}`.trim();
  }

  if (/^gpt-/i.test(base)) {
    const parts = base.slice(4).split(/[-_\s]+/).filter(Boolean);
    if (parts.length >= 2 && /^\d+(?:\.\d+)*$/.test(parts[0])) {
      return `${parts.slice(1).join('-').toLowerCase()} ${parts[0]}`;
    }
    return parts.join(' ').toLowerCase();
  }

  if (/^claude-/i.test(base)) {
    const human = formatModelHumanName(base);
    return human ? human.replace(/^Claude\s+/i, '') : base;
  }

  return formatModelHumanName(base);
}

/**
 * Formats an AGY subagent model badge combining requested tier and resolved underlying model.
 *
 * @param {string | null | undefined} requestedTier
 * @param {string | null | undefined} resolvedModel
 * @returns {{ text: string, title: string }}
 */
export function formatAgyModelBadge(requestedTier, resolvedModel) {
  const rawTier = String(requestedTier || '').trim().toLowerCase();
  const tierLabel = rawTier === 'flash_lite' ? 'flash-lite' : rawTier || 'inherit';
  const resolvedShort = extractModelShortName(resolvedModel);

  if (resolvedShort && resolvedShort.toLowerCase() !== tierLabel.replace(/-/g, ' ')) {
    return {
      text: `${tierLabel} · ${resolvedShort}`,
      title: `AGY ${tierLabel} (${resolvedModel})`,
    };
  }
  if (resolvedShort) {
    return {
      text: resolvedShort,
      title: `AGY ${resolvedModel}`,
    };
  }
  return {
    text: tierLabel,
    title: `AGY ${tierLabel}`,
  };
}

/**
 * Ensures an AGY `invoke_subagent` Role carries a concise leading model tag so
 * native AGY subagent cards in chat display the assigned model immediately.
 *
 * @param {string} role
 * @param {string | null | undefined} requestedTier
 * @param {string | null | undefined} parentResolvedModel
 * @returns {{ role: string, cleanRole: string, changed: boolean, prefix: string }}
 */
export function formatRoleWithModelPrefix(role, requestedTier = 'inherit', parentResolvedModel = null) {
  const trimmed = String(role || 'Subagent').trim() || 'Subagent';
  const tier = String(requestedTier || 'inherit').trim().toLowerCase() || 'inherit';

  let prefix = '[Inherit]';
  if (tier === 'flash') {
    prefix = '[Flash]';
  } else if (tier === 'flash_lite') {
    prefix = '[Flash Lite]';
  } else if (tier === 'pro') {
    prefix = '[Pro]';
  } else if (tier === 'inherit') {
    const parentShort = extractModelShortName(parentResolvedModel);
    prefix = parentShort ? `[Inherit · ${parentShort}]` : '[Inherit]';
  } else {
    const customShort = extractModelShortName(tier) || titleWord(tier);
    prefix = `[${customShort}]`;
  }

  const cleanRole = trimmed.replace(MODEL_PREFIX_TAG_RE, '').trim() || trimmed;
  if (MODEL_PREFIX_TAG_RE.test(trimmed) || MODEL_SUFFIX_PAREN_RE.test(trimmed)) {
    return { role: trimmed, cleanRole, changed: false, prefix };
  }

  return {
    role: `${prefix} ${trimmed}`,
    cleanRole: trimmed,
    changed: true,
    prefix,
  };
}

/**
 * Distinguishes AGY CLI (`antigravity-cli`) vs Antigravity IDE / 2.0 surfaces
 * using standard hook metadata paths (`transcriptPath` / `artifactDirectoryPath`).
 *
 * @param {{ transcriptPath?: string, artifactDirectoryPath?: string }} payload
 * @returns {'cli' | 'ide' | 'unknown'}
 */
export function detectClientSurface(payload = {}) {
  const combined = `${payload?.transcriptPath || ''} ${payload?.artifactDirectoryPath || ''}`;
  if (/(?:^|[\\/])antigravity-cli(?:[\\/]|$)/i.test(combined)) {
    return 'cli';
  }
  if (/(?:^|[\\/])antigravity(?:-ide)?(?:[\\/]|$)/i.test(combined)) {
    return 'ide';
  }
  return 'unknown';
}

function readTailText(filePath, maxBytes) {
  if (!filePath || typeof filePath !== 'string') return '';
  try {
    if (!fs.existsSync(filePath)) return '';
    const stat = fs.statSync(filePath);
    if (stat.size <= 0) return '';
    if (stat.size <= maxBytes) {
      return fs.readFileSync(filePath, 'utf8');
    }
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(maxBytes);
      const bytesRead = fs.readSync(fd, buf, 0, maxBytes, stat.size - maxBytes);
      return buf.toString('utf8', 0, bytesRead);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

/**
 * Reads the most recent concrete model ID from a conversation `transcript.jsonl`.
 *
 * @param {string | null | undefined} transcriptPath
 * @returns {string | null}
 */
export function readLastModelFromTranscript(transcriptPath) {
  const text = readTailText(transcriptPath, TAIL_BYTES_PARENT);
  if (!text) return null;
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line || !line.includes('"model"')) continue;
    try {
      const parsed = JSON.parse(line);
      const model = typeof parsed?.model === 'string' ? parsed.model.trim() : '';
      if (model && !/^auto$/i.test(model)) {
        return model;
      }
    } catch {
      // ignore truncated first line in tail slice
    }
  }
  return null;
}

function fileUriToLocalPath(uri) {
  if (!uri || typeof uri !== 'string') return null;
  const trimmed = uri.trim();
  if (!trimmed) return null;
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return null;
    }
  }
  return path.resolve(trimmed);
}

export function toFileUriSafe(filePath) {
  if (!filePath || typeof filePath !== 'string') return null;
  try {
    return pathToFileURL(path.resolve(filePath)).href;
  } catch {
    return null;
  }
}

/**
 * Extracts all subagent creation records from the tail of a parent `transcript.jsonl`.
 *
 * @param {string | null | undefined} parentTranscriptPath
 * @returns {Array<{ childConversationId: string, logPath: string | null, logUri: string | null, stepIndex: number | null, createdAtMs: number | null }>}
 */
export function extractSubagentSpawnsFromTranscript(parentTranscriptPath) {
  const text = readTailText(parentTranscriptPath, TAIL_BYTES_PARENT);
  if (!text) return [];
  const results = [];
  const seenIds = new Set();
  const lines = text.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || !line.includes('Created the following subagent')) continue;
    try {
      const entry = JSON.parse(line);
      const content = typeof entry?.content === 'string' ? entry.content : '';
      const markerIdx = content.indexOf('Created the following subagent:');
      if (markerIdx === -1) continue;
      const braceStart = content.indexOf('{', markerIdx);
      const braceEnd = content.lastIndexOf('}');
      if (braceStart === -1 || braceEnd <= braceStart) continue;
      const spawned = JSON.parse(content.slice(braceStart, braceEnd + 1));
      const childConversationId = String(spawned?.conversationId || '').trim();
      if (!childConversationId || seenIds.has(childConversationId)) continue;
      seenIds.add(childConversationId);
      const logUri = typeof spawned?.logAbsoluteUri === 'string' ? spawned.logAbsoluteUri.trim() : null;
      const logPath = fileUriToLocalPath(logUri);
      const createdAtMs = entry?.created_at ? Date.parse(entry.created_at) : NaN;
      results.push({
        childConversationId,
        logPath,
        logUri: logUri || (logPath ? toFileUriSafe(logPath) : null),
        stepIndex: typeof entry?.step_index === 'number' ? entry.step_index : null,
        createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : null,
      });
    } catch {
      // skip malformed/truncated entries
    }
  }
  return results;
}

/**
 * Checks whether the parent transcript already received a message back from `childConversationId`.
 *
 * @param {string | null | undefined} parentTranscriptPath
 * @param {string | null | undefined} childConversationId
 * @returns {boolean}
 */
export function hasParentReceivedSubagentMessage(parentTranscriptPath, childConversationId) {
  if (!parentTranscriptPath || !childConversationId) return false;
  const text = readTailText(parentTranscriptPath, TAIL_BYTES_PARENT);
  if (!text) return false;
  return text.includes(`sender=${childConversationId}`);
}

/**
 * Extracts a concise single-line objective from an `invoke_subagent` Prompt.
 *
 * @param {string | null | undefined} prompt
 * @param {string | null | undefined} fallbackRole
 * @returns {string}
 */
export function extractAgyObjective(prompt, fallbackRole = '') {
  const raw = String(prompt || '').trim();
  if (!raw) return String(fallbackRole || '').trim().slice(0, 200);
  const contractMatch = raw.match(/(?:^|\n)\s*[-*]?\s*objective\s*:\s*([^\n]+)/i);
  if (contractMatch && contractMatch[1]) {
    return contractMatch[1].replace(/\s+/g, ' ').trim().slice(0, 240);
  }
  const firstLine = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l && !/^closed-world task contract/i.test(l));
  return (firstLine || String(fallbackRole || '')).replace(/\s+/g, ' ').trim().slice(0, 200);
}

function unwrapArgString(val) {
  if (typeof val !== 'string') return '';
  let s = val.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === 'string') s = parsed;
    } catch {
      s = s.slice(1, -1);
    }
  }
  return s.replace(/\s+/g, ' ').trim();
}

function formatToolCallStep(tc) {
  const name = String(tc?.name || 'tool').trim();
  const args = tc?.args && typeof tc.args === 'object' ? tc.args : {};
  const filePath = unwrapArgString(args.Path || args.path || args.FilePath || '');
  if (filePath) {
    return `${name} ${path.basename(filePath)}`.slice(0, 120);
  }
  const cmd = unwrapArgString(args.CommandLine || args.command || '');
  if (cmd) {
    return `${name}: ${cmd.slice(0, 90)}`;
  }
  const query = unwrapArgString(args.query || args.Query || args.Pattern || '');
  if (query) {
    return `${name}: ${query.slice(0, 80)}`;
  }
  if (name === 'send_message') {
    return 'send_message -> parent';
  }
  return name.slice(0, 100);
}

function extractThinkingLines(thinkingText) {
  if (!thinkingText || typeof thinkingText !== 'string') return [];
  return thinkingText
    .split(/\r?\n/)
    .map((l) => l.replace(/^\*\*|\*\*$/g, '').trim())
    .filter((l) => l.length >= 6)
    .map((l) => l.slice(0, 180));
}

function summarizeOutputPreview(content) {
  if (!content || typeof content !== 'string') return '';
  const cleaned = content
    .replace(/```[a-z]*\s*/gi, '')
    .replace(/```/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, MAX_PREVIEW_CHARS);
}

/**
 * Parses an AGY native subagent's `transcript.jsonl` into the unified live telemetry
 * shape shared with Codex workers (`resolvedModel`, `timeline`, `reasoningLines`,
 * `messagePreview`, `liveUsage`, `status`, `phase`, `liveActivity`).
 *
 * @param {string | null | undefined} childTranscriptPath
 * @param {object} [options]
 * @returns {object | null}
 */
export function parseAgyTranscriptTelemetry(
  childTranscriptPath,
  { nowMs = Date.now(), parentTranscriptPath = null, childConversationId = null } = {},
) {
  if (!childTranscriptPath || typeof childTranscriptPath !== 'string') return null;
  let stat;
  try {
    stat = fs.statSync(childTranscriptPath);
  } catch {
    return null;
  }

  const text = readTailText(childTranscriptPath, TAIL_BYTES_CHILD);
  if (!text) return null;

  let resolvedModel = null;
  const timeline = [];
  const reasoningLines = [];
  let messagePreview = '';
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let firstTs = null;
  let lastTs = null;
  let lastPlanner = null;
  let lastEntry = null;
  let sentMessageToParent = false;
  let sawError = false;
  let plannerCount = 0;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    lastEntry = entry;

    const ts = entry.created_at ? Date.parse(entry.created_at) : NaN;
    if (Number.isFinite(ts)) {
      if (firstTs === null) firstTs = ts;
      lastTs = ts;
    }

    if (entry.status === 'ERROR' || entry.type === 'ERROR_MESSAGE') {
      sawError = true;
    }

    if (entry.type === 'PLANNER_RESPONSE') {
      plannerCount += 1;
      lastPlanner = entry;
      if (typeof entry.model === 'string' && entry.model.trim() && !/^auto$/i.test(entry.model.trim())) {
        resolvedModel = entry.model.trim();
      }
      inputTokens += Number(entry.input_tokens) || 0;
      cachedInputTokens += Number(entry.cache_read_tokens) || 0;
      outputTokens += Number(entry.output_tokens) || 0;

      if (entry.thinking) {
        for (const tLine of extractThinkingLines(entry.thinking)) {
          reasoningLines.push(tLine);
        }
      }

      if (Array.isArray(entry.tool_calls)) {
        for (const tc of entry.tool_calls) {
          const step = formatToolCallStep(tc);
          if (step) timeline.push(step);
          if (tc?.name === 'send_message') {
            sentMessageToParent = true;
            const msg = unwrapArgString(tc?.args?.Message || tc?.args?.message || '');
            if (msg && !messagePreview) {
              messagePreview = summarizeOutputPreview(msg);
            }
          }
        }
      }

      if (typeof entry.content === 'string' && entry.content.trim()) {
        messagePreview = summarizeOutputPreview(entry.content);
      }
    }
  }

  const lastPlannerHasTools = Array.isArray(lastPlanner?.tool_calls) && lastPlanner.tool_calls.length > 0;
  const parentNotified = hasParentReceivedSubagentMessage(parentTranscriptPath, childConversationId);
  const mtimeAgeMs = Math.max(0, nowMs - stat.mtimeMs);

  let status = 'running';
  let phase = 'working';
  let liveActivity = timeline.length > 0 ? timeline[timeline.length - 1] : 'Running AGY subagent';

  if (sawError && lastEntry && (lastEntry.status === 'ERROR' || lastEntry.type === 'ERROR_MESSAGE')) {
    status = 'failed';
    phase = 'failed';
    liveActivity = 'Subagent error';
  } else if (
    (lastPlanner && lastPlanner.status === 'DONE' && !lastPlannerHasTools && plannerCount > 0) ||
    (sentMessageToParent && lastEntry?.type === 'GENERIC' && String(lastEntry?.content || '').includes('Message sent')) ||
    parentNotified
  ) {
    status = 'succeeded';
    phase = 'completed';
    liveActivity = `Completed (${timeline.length} steps)`;
  } else if (mtimeAgeMs > STALE_RUNNING_MS && plannerCount > 0) {
    status = 'succeeded';
    phase = 'completed';
    liveActivity = `Completed (${timeline.length} steps)`;
  } else if (reasoningLines.length > 0 && timeline.length === 0) {
    phase = 'thinking';
    liveActivity = reasoningLines[reasoningLines.length - 1].slice(0, 96);
  }

  const hasUsage = inputTokens > 0 || outputTokens > 0;
  return {
    resolvedModel,
    timeline: timeline.slice(-MAX_TIMELINE_STEPS),
    reasoningLines: reasoningLines.slice(-MAX_REASONING_LINES),
    messagePreview,
    liveUsage: hasUsage ? { inputTokens, cachedInputTokens, outputTokens } : null,
    startedAtMs: firstTs,
    lastEventAtMs: lastTs || stat.mtimeMs,
    status,
    phase,
    liveActivity,
  };
}

/**
 * Generates a human-readable Markdown summary report for an AGY subagent run,
 * matching Codex's `$PLUGIN_DATA/runs/<jobId>.md` side-pane UX.
 *
 * @param {object} info
 * @returns {string}
 */
export function buildAgyReadableReport(info) {
  const badge = formatAgyModelBadge(info.requestedModel, info.resolvedModel);
  const usage = info.liveUsage && typeof info.liveUsage === 'object' ? info.liveUsage : null;
  const inTok = Number(usage?.inputTokens) || 0;
  const cachedTok = Number(usage?.cachedInputTokens) || 0;
  const outTok = Number(usage?.outputTokens) || 0;
  const hitPct = inTok > 0 ? `${Math.round((cachedTok / inTok) * 100)}%` : 'n/a';
  const lines = [
    `# AGY Subagent Run: ${info.cleanRole || info.scopeKey || info.jobId}`,
    '',
    `- **Family**: AGY Native Subagent (\`${info.typeName || 'subagent'}\`)`,
    `- **Status**: \`${info.status || 'succeeded'}\``,
    `- **Assigned Model**: \`${badge.text}\`${info.resolvedModel ? ` (\`${info.resolvedModel}\`)` : ''}`,
  ];
  if (info.fallbackApplied) {
    lines.push(`- **Quota Fallback**: Yes${info.fallbackReason ? ` (${info.fallbackReason})` : ''}`);
  }
  lines.push(`- **Duration**: ${Math.max(0, Math.round(Number(info.elapsedSec) || 0))}s`);
  if (inTok > 0 || outTok > 0) {
    lines.push(`- **Tokens**: In ${inTok.toLocaleString()} (${hitPct} cache) · Out ${outTok.toLocaleString()}`);
  }
  if (info.childConversationId) {
    lines.push(`- **Subagent Conversation**: \`${info.childConversationId}\``);
  }
  if (info.logPath) {
    lines.push(`- **Raw Transcript**: \`${info.logPath}\``);
  }
  lines.push('', '## Objective', '', info.objective || '_No objective recorded._');

  const steps = Array.isArray(info.timeline) ? info.timeline : [];
  if (steps.length > 0) {
    lines.push('', `## Steps (${steps.length})`, '');
    for (const step of steps) {
      lines.push(`- \`${step}\``);
    }
  }

  const thoughts = Array.isArray(info.reasoningLines) ? info.reasoningLines : [];
  if (thoughts.length > 0) {
    lines.push('', '## Thinking Highlights', '');
    for (const thought of thoughts) {
      lines.push(`- ${thought}`);
    }
  }

  if (info.messagePreview) {
    lines.push('', '## Output Summary', '', info.messagePreview);
  }

  return `${lines.join('\n')}\n`;
}

// --- Persistence under $PLUGIN_DATA/agy-subagents/ ---

export function getAgySubagentsDir(dataDir) {
  return path.join(dataDir, 'agy-subagents');
}

export function getAgySubagentsFilePath(dataDir, conversationId) {
  return path.join(getAgySubagentsDir(dataDir), `${sanitizeId(conversationId)}.json`);
}

function readJsonFileSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    return raw.trim() ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function readAgySubagents(dataDir, conversationId = null) {
  if (conversationId) {
    const data = readJsonFileSafe(getAgySubagentsFilePath(dataDir, conversationId));
    return Array.isArray(data) ? data : [];
  }
  const dir = getAgySubagentsDir(dataDir);
  if (!fs.existsSync(dir)) return [];
  const all = [];
  for (const entry of fs.readdirSync(dir)) {
    if (!entry.endsWith('.json')) continue;
    const list = readJsonFileSafe(path.join(dir, entry));
    if (Array.isArray(list)) {
      for (const item of list) {
        if (item && typeof item === 'object') all.push(item);
      }
    }
  }
  all.sort((a, b) => (Number(b.startedAtMs) || 0) - (Number(a.startedAtMs) || 0));
  return all;
}

export function upsertAgySubagent(dataDir, conversationId, record) {
  if (!dataDir || !conversationId || !record) return null;
  const filePath = getAgySubagentsFilePath(dataDir, conversationId);
  const list = readAgySubagents(dataDir, conversationId);
  const now = Date.now();
  const keyMatch = (item) =>
    (record.jobId && item.jobId === record.jobId) ||
    (record.toolCallId && item.toolCallId === record.toolCallId) ||
    (record.childConversationId && item.childConversationId === record.childConversationId);

  const idx = list.findIndex(keyMatch);
  const merged = {
    ...(idx >= 0 ? list[idx] : {}),
    ...record,
    family: 'agy',
    conversationId: String(conversationId),
    startedAtMs: (idx >= 0 ? list[idx].startedAtMs : null) || record.startedAtMs || now,
    updatedAtMs: now,
  };
  if (!merged.jobId) {
    const suffix = merged.childConversationId
      ? merged.childConversationId.slice(0, 8)
      : merged.toolCallId
        ? sanitizeId(merged.toolCallId).slice(-10)
        : String(now).slice(-8);
    merged.jobId = `agy-${suffix}`;
  }

  if (idx >= 0) {
    list[idx] = merged;
  } else {
    list.push(merged);
  }
  // Cap per-conversation history at 40 entries
  const trimmed = list.slice(-40);
  writeAtomicJson(filePath, trimmed);
  return merged;
}

/**
 * Resolves the active Superagent's model metadata from the most recently updated
 * `/codex`-enabled session file under `$PLUGIN_DATA/sessions/`.
 *
 * @param {string} dataDir
 * @returns {{ conversationId: string, modelId: string | null, displayName: string | null, shortName: string | null, clientSurface: string } | null}
 */
export function getActiveSuperagentInfo(dataDir) {
  if (!dataDir) return null;
  const sessionsDir = path.join(dataDir, 'sessions');
  if (!fs.existsSync(sessionsDir)) return null;

  let best = null;
  for (const entry of fs.readdirSync(sessionsDir)) {
    if (!entry.endsWith('.json') || entry.endsWith('.last-tool.json')) continue;
    const session = readJsonFileSafe(path.join(sessionsDir, entry));
    if (!session || session.enabled !== true) continue;
    const ts = Number(session.updatedAt) || Date.parse(session.updatedAt || '') || 0;
    if (!best || ts >= best.ts) {
      best = { ts, session };
    }
  }
  if (!best) return null;

  const { session } = best;
  const fromTranscript = session.transcriptPath
    ? readLastModelFromTranscript(session.transcriptPath)
    : null;
  const rawModel =
    fromTranscript ||
    (session.superagentModel && !/^auto$/i.test(session.superagentModel) ? session.superagentModel : null) ||
    (session.modelName && !/^auto$/i.test(session.modelName) ? session.modelName : null);

  return {
    conversationId: String(session.conversationId || ''),
    modelId: rawModel || null,
    displayName: formatModelHumanName(rawModel),
    shortName: extractModelShortName(rawModel),
    clientSurface: session.clientSurface || 'unknown',
  };
}

function toUnifiedActiveJob(record, nowMs) {
  const startedMs = Number(record.startedAtMs) || nowMs;
  const elapsedSec =
    record.status === 'running'
      ? Math.max(0, Math.round((nowMs - startedMs) / 1000))
      : Math.max(0, Math.round(Number(record.elapsedSec) || ((record.finishedAtMs || nowMs) - startedMs) / 1000));
  return {
    family: 'agy',
    jobId: record.jobId,
    conversationId: record.conversationId,
    childConversationId: record.childConversationId || null,
    scopeKey: record.cleanRole || record.role || record.typeName || record.jobId,
    role: record.role || record.cleanRole || null,
    typeName: record.typeName || null,
    mode: 'subagent',
    model: record.resolvedModel || record.requestedModel || 'inherit',
    requestedModel: record.requestedModel || 'inherit',
    resolvedModel: record.resolvedModel || null,
    effort: null,
    fallbackApplied: Boolean(record.fallbackApplied),
    fallbackReason: record.fallbackReason || null,
    objective: record.objective || '',
    targetFiles: [],
    status: record.status || 'running',
    phase: record.phase || record.status || 'working',
    liveActivity: record.liveActivity || 'Running AGY subagent',
    timeline: Array.isArray(record.timeline) ? record.timeline : [],
    reasoningLines: Array.isArray(record.reasoningLines) ? record.reasoningLines : [],
    messagePreview: record.messagePreview || '',
    liveUsage: record.liveUsage || null,
    elapsedSec,
    worktreePath: null,
    logPath: record.logPath || null,
    logUri: record.logUri || (record.logPath ? toFileUriSafe(record.logPath) : null),
    diffPath: null,
    diffUri: null,
    reportPath: record.reportPath || null,
    reportUri: record.reportUri || (record.reportPath ? toFileUriSafe(record.reportPath) : null),
  };
}

/**
 * Refreshes tracked AGY native subagents (strictly those created inside `/codex`
 * sessions) by tailing their child `transcript.jsonl`, synthesizing readable `.md`
 * reports and recording unified `family: 'agy'` metrics on completion.
 *
 * @param {string} dataDir
 * @param {{ stateStore?: { appendMetric: Function, getRunsDir?: Function } | null, conversationId?: string | null, nowMs?: number }} [options]
 * @returns {{ activeJobs: Array<object>, allRecords: Array<object> }}
 */
export function syncAgySubagentsState(dataDir, { stateStore = null, conversationId = null, nowMs = Date.now() } = {}) {
  const dir = getAgySubagentsDir(dataDir);
  if (!fs.existsSync(dir)) return { activeJobs: [], allRecords: [] };

  const files = conversationId
    ? [`${sanitizeId(conversationId)}.json`]
    : fs.readdirSync(dir).filter((f) => f.endsWith('.json'));

  const activeJobs = [];
  const allRecords = [];
  const runsDir = stateStore?.getRunsDir ? stateStore.getRunsDir() : path.join(dataDir, 'runs');

  for (const fileName of files) {
    const filePath = path.join(dir, fileName);
    const list = readJsonFileSafe(filePath);
    if (!Array.isArray(list) || list.length === 0) continue;

    let dirty = false;
    const boundChildIds = new Set(list.map((r) => r?.childConversationId).filter(Boolean));
    let parentSpawnsCache = null;

    for (let i = 0; i < list.length; i += 1) {
      const rec = list[i];
      if (!rec || typeof rec !== 'object') continue;

      // Lazily bind childConversationId + logPath from parent transcript if PostToolUse hadn't seen it yet
      if (!rec.childConversationId && rec.parentTranscriptPath && rec.status === 'running') {
        if (parentSpawnsCache === null) {
          parentSpawnsCache = extractSubagentSpawnsFromTranscript(rec.parentTranscriptPath);
        }
        const candidate = parentSpawnsCache.find(
          (sp) =>
            !boundChildIds.has(sp.childConversationId) &&
            (!sp.createdAtMs || !rec.startedAtMs || sp.createdAtMs >= rec.startedAtMs - 15000),
        );
        if (candidate) {
          rec.childConversationId = candidate.childConversationId;
          rec.logPath = candidate.logPath;
          rec.logUri = candidate.logUri;
          rec.jobId = `agy-${candidate.childConversationId.slice(0, 8)}`;
          boundChildIds.add(candidate.childConversationId);
          dirty = true;
        }
      }

      // Tail child transcript for live progress & completion
      if (rec.logPath && (rec.status === 'running' || !rec.metricRecorded)) {
        const telemetry = parseAgyTranscriptTelemetry(rec.logPath, {
          nowMs,
          parentTranscriptPath: rec.parentTranscriptPath,
          childConversationId: rec.childConversationId,
        });
        if (telemetry) {
          if (telemetry.resolvedModel && telemetry.resolvedModel !== rec.resolvedModel) {
            rec.resolvedModel = telemetry.resolvedModel;
            dirty = true;
          }
          rec.timeline = telemetry.timeline;
          rec.reasoningLines = telemetry.reasoningLines;
          rec.messagePreview = telemetry.messagePreview;
          rec.liveUsage = telemetry.liveUsage;
          rec.phase = telemetry.phase;
          rec.liveActivity = telemetry.liveActivity;
          if (telemetry.status !== rec.status) {
            rec.status = telemetry.status;
            dirty = true;
          }
          if (telemetry.status !== 'running' && !rec.finishedAtMs) {
            rec.finishedAtMs = telemetry.lastEventAtMs || nowMs;
            rec.elapsedSec = Math.max(0, Math.round((rec.finishedAtMs - (rec.startedAtMs || rec.finishedAtMs)) / 1000));
            dirty = true;
          }
        }
      } else if (rec.status === 'running' && nowMs - (Number(rec.startedAtMs) || nowMs) > STALE_RUNNING_MS) {
        rec.status = 'succeeded';
        rec.phase = 'completed';
        rec.finishedAtMs = nowMs;
        rec.elapsedSec = Math.max(0, Math.round((nowMs - (Number(rec.startedAtMs) || nowMs)) / 1000));
        dirty = true;
      }

      // On first completion: generate readable Markdown report & record unified metric
      if (rec.status !== 'running' && !rec.metricRecorded) {
        rec.finishedAtMs = rec.finishedAtMs || nowMs;
        rec.elapsedSec =
          Number.isFinite(rec.elapsedSec)
            ? rec.elapsedSec
            : Math.max(0, Math.round((rec.finishedAtMs - (Number(rec.startedAtMs) || rec.finishedAtMs)) / 1000));

        try {
          fs.mkdirSync(runsDir, { recursive: true });
          const reportPath = path.join(runsDir, `${sanitizeId(rec.jobId)}.md`);
          fs.writeFileSync(reportPath, buildAgyReadableReport(rec), 'utf8');
          rec.reportPath = reportPath;
          rec.reportUri = toFileUriSafe(reportPath);
        } catch {
          // Non-fatal: keep logUri fallback
        }

        if (stateStore && typeof stateStore.appendMetric === 'function') {
          const inTok = Number(rec.liveUsage?.inputTokens) || 0;
          const cachedTok = Number(rec.liveUsage?.cachedInputTokens) || 0;
          const outTok = Number(rec.liveUsage?.outputTokens) || 0;
          const hitRate = inTok > 0 ? Math.min(1, Math.max(0, cachedTok / inTok)) : null;
          stateStore.appendMetric({
            family: 'agy',
            jobId: rec.jobId,
            scopeKey: rec.cleanRole || rec.role || rec.typeName || rec.jobId,
            conversationId: rec.conversationId,
            childConversationId: rec.childConversationId || null,
            mode: 'subagent',
            status: rec.status,
            driverUsed: 'agy-native',
            model: rec.resolvedModel || rec.requestedModel || 'inherit',
            requestedModel: rec.requestedModel || 'inherit',
            resolvedModel: rec.resolvedModel || null,
            effort: null,
            fallbackApplied: Boolean(rec.fallbackApplied),
            fallbackReason: rec.fallbackReason || null,
            inputTokens: inTok,
            cachedInputTokens: cachedTok,
            outputTokens: outTok,
            hitRate,
            elapsedSec: rec.elapsedSec,
            startedAt: rec.startedAtMs || rec.finishedAtMs,
            finishedAt: rec.finishedAtMs,
            logPath: rec.logPath || null,
            logUri: rec.logUri || null,
            diffPath: null,
            diffUri: null,
            reportPath: rec.reportPath || null,
            reportUri: rec.reportUri || null,
          });
          rec.metricRecorded = true;
          dirty = true;
        }
      }

      allRecords.push(rec);
      if (rec.status === 'running') {
        activeJobs.push(toUnifiedActiveJob(rec, nowMs));
      }
    }

    if (dirty) {
      try {
        writeAtomicJson(filePath, list);
      } catch {
        // Ignore transient write lock during polling
      }
    }
  }

  activeJobs.sort((a, b) => (Number(b.elapsedSec) || 0) - (Number(a.elapsedSec) || 0));
  return { activeJobs, allRecords };
}
