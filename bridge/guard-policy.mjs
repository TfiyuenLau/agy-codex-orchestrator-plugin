/**
 * Guard Policy & Deterministic Prompt Builder for headless offline Codex execution.
 *
 * CRITICAL FOR PROMPT CACHE:
 * `ANTI_DEFENSIVE_PREFIX` MUST remain byte-identical across turns and runs.
 * NEVER embed timestamps, job IDs, or dynamic state inside the prefix.
 */

export const ANTI_DEFENSIVE_PREFIX = Object.freeze(
  [
    'You are executing a closed-world offline implementation task delegated by an architect.',
    'Operating rules (strictly enforced):',
    '1. Implement all requested edits directly in the listed targetFiles on disk. Do NOT ask clarifying questions, do NOT wait for confirmation, and do NOT stop at a plan or description.',
    '2. Never refuse due to "missing context" or "incomplete specification" when the relevant source files exist in the local workspace. Inspect the local files directly and apply sound engineering judgment consistent with the interfaceContract.',
    '3. Stay strictly within targetFiles and respect all nonGoals. Do not refactor unrelated code.',
    '4. You are in a strictly offline sandbox: NEVER run git commit, git push, package installs (npm/pip/cargo/etc.), or network calls.',
    '5. After applying edits, run the specified verifyCommand (if provided and not "none") and report concise factual verification results.',
    '6. Emit a single line `BLOCKER: <CATEGORY>: <reason>` ONLY if genuinely blocked by a missing dependency, required network access, unavailable external service, or hard contract conflict that cannot be resolved offline.',
  ].join('\n'),
);

export const READ_ONLY_REVIEW_PREFIX = Object.freeze(
  [
    'You are performing a read-only offline code review delegated by an architect.',
    'Operating rules (strictly enforced):',
    '1. Do NOT modify any files. Inspect the diff and local workspace files directly.',
    '2. Report concrete, actionable findings classified by severity: Blocker, Warning, or Suggestion, with exact file paths and line references.',
    '3. Do not ask clarifying questions or emit generic filler. If no issues exist, state "No blockers found." concisely.',
  ].join('\n'),
);

function formatList(items) {
  if (!Array.isArray(items) || items.length === 0) return '- (none)';
  return items.map((item) => `- ${String(item)}`).join('\n');
}

/**
 * Deterministic prompt builder for `'execute'` and `'review'` modes.
 *
 * @param {{ contract?: object, handoffSummary?: string | null, mode?: 'execute' | 'review' }} params
 * @returns {string}
 */
export function buildClosedWorldPrompt({ contract = {}, handoffSummary = null, mode = 'execute' } = {}) {
  const isReview = mode === 'review';
  const sections = [isReview ? READ_ONLY_REVIEW_PREFIX : ANTI_DEFENSIVE_PREFIX];

  if (handoffSummary && String(handoffSummary).trim()) {
    sections.push(`## Thread Handoff Context\n${String(handoffSummary).trim()}`);
  }

  if (isReview) {
    const parts = [];
    if (contract.objective) {
      parts.push(`### Review Scope\n${String(contract.objective).trim()}`);
    }
    if (contract.criteria) {
      const criteriaText = Array.isArray(contract.criteria)
        ? formatList(contract.criteria)
        : String(contract.criteria).trim();
      parts.push(`### Review Criteria\n${criteriaText}`);
    }
    if (Array.isArray(contract.targetFiles) && contract.targetFiles.length > 0) {
      parts.push(`### Target Files\n${formatList(contract.targetFiles)}`);
    }
    if (contract.targetDiff) {
      parts.push(`### Target Diff\n\`\`\`diff\n${String(contract.targetDiff).trim()}\n\`\`\``);
    }
    if (contract.interfaceContract) {
      parts.push(`### Interface Contract\n${String(contract.interfaceContract).trim()}`);
    }
    sections.push(`## Review Contract\n${parts.join('\n\n')}`);
    return sections.join('\n\n');
  }

  const contractParts = [
    `### Objective\n${String(contract.objective || '(no objective provided)').trim()}`,
    `### Target Files (Write Allowlist)\n${formatList(contract.targetFiles)}`,
  ];

  if (contract.interfaceContract && String(contract.interfaceContract).trim()) {
    contractParts.push(`### Interface Contract\n${String(contract.interfaceContract).trim()}`);
  }

  if (Array.isArray(contract.nonGoals) && contract.nonGoals.length > 0) {
    contractParts.push(`### Non-Goals (Do Not Modify)\n${formatList(contract.nonGoals)}`);
  }

  if (contract.verifyCommand && String(contract.verifyCommand).trim()) {
    contractParts.push(`### Verify Command\n\`${String(contract.verifyCommand).trim()}\``);
  }

  if (Array.isArray(contract.replanIf) && contract.replanIf.length > 0) {
    contractParts.push(`### Re-plan / Escalate Conditions\n${formatList(contract.replanIf)}`);
  }

  sections.push(`## Closed-World Task Contract\n${contractParts.join('\n\n')}`);
  return sections.join('\n\n');
}

/**
 * Short deterministic nudge sent on the same thread when a write task finishes
 * with 0 file changes and no `BLOCKER:` line.
 *
 * @param {object} [contract={}]
 * @returns {string}
 */
export function buildNoOpNudgePrompt(contract = {}) {
  const targets =
    Array.isArray(contract.targetFiles) && contract.targetFiles.length > 0
      ? contract.targetFiles.join(', ')
      : 'the requested targetFiles';

  const verifyHint =
    contract.verifyCommand && String(contract.verifyCommand).trim() && contract.verifyCommand !== 'none'
      ? ` Then run \`${String(contract.verifyCommand).trim()}\`.`
      : '';

  return [
    `No file changes were written on disk and no BLOCKER line was emitted.`,
    `Proceed immediately: directly apply the required edits to ${targets} now without asking questions.${verifyHint}`,
    `Only if you are genuinely blocked by a missing dependency, network requirement, or external service, respond with a single line: BLOCKER: <CATEGORY>: <reason>.`,
  ].join('\n');
}

/**
 * Parses a structured blocker signal `BLOCKER: <CATEGORY>: <reason>` from text.
 *
 * @param {string} text
 * @returns {{ category: string, reason: string } | null}
 */
export function parseBlocker(text) {
  if (!text || typeof text !== 'string') return null;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    // Match `BLOCKER: CATEGORY: reason` (excluding template placeholders like <CATEGORY>)
    const match = line.match(/^BLOCKER:\s*([A-Z][A-Z0-9_-]{1,40})\s*:\s*(.+?)\s*$/);
    if (match) {
      const category = match[1].trim();
      const reason = match[2].trim();
      if (reason && !/^<[^>]+>$/.test(reason)) {
        return { category, reason };
      }
    }
  }

  return null;
}

/**
 * Evaluates a write-task execution turn and enforces:
 * - Blocker detection (`BLOCKER: <CATEGORY>: <reason>`)
 * - `no_op_refusal` interception (max 1 same-thread nudge, then fail + escalate)
 * - 2-round `ESCALATE_TO_MASTER` stop-loss
 *
 * @param {{
 *   changedFiles?: string[],
 *   assistantText?: string,
 *   verifyResult?: { passed?: boolean, exitCode?: number, skipped?: boolean } | null,
 *   round?: number,
 *   maxRounds?: number,
 *   alreadyNudged?: boolean,
 * }} params
 * @returns {{
 *   action: 'succeed' | 'nudge_no_op' | 'fail_no_op' | 'blocked' | 'retry_or_fail' | 'escalate',
 *   status: string,
 *   blocker: { category: string, reason: string } | null,
 *   escalation: string | null,
 * }}
 */
export function evaluateExecutionOutcome({
  changedFiles = [],
  assistantText = '',
  verifyResult = null,
  round = 1,
  maxRounds = 2,
  alreadyNudged = false,
} = {}) {
  const blocker = parseBlocker(assistantText);
  if (blocker) {
    return {
      action: 'blocked',
      status: 'blocked',
      blocker,
      escalation: null,
    };
  }

  const files = Array.isArray(changedFiles) ? changedFiles.filter(Boolean) : [];
  if (files.length === 0) {
    if (!alreadyNudged) {
      return {
        action: 'nudge_no_op',
        status: 'no_op_refusal',
        blocker: null,
        escalation: null,
      };
    }
    return {
      action: 'fail_no_op',
      status: 'no_op_refusal',
      blocker: null,
      escalation: 'ESCALATE_TO_MASTER',
    };
  }

  const verificationPassed =
    !verifyResult ||
    verifyResult.skipped === true ||
    verifyResult.passed === true ||
    (verifyResult.passed === undefined && verifyResult.exitCode === 0);

  if (verificationPassed) {
    return {
      action: 'succeed',
      status: 'succeeded',
      blocker: null,
      escalation: null,
    };
  }

  const effectiveMaxRounds = Number.isFinite(Number(maxRounds)) && Number(maxRounds) >= 1
    ? Number(maxRounds)
    : 2;

  if (round >= effectiveMaxRounds) {
    return {
      action: 'escalate',
      status: 'failed',
      blocker: null,
      escalation: 'ESCALATE_TO_MASTER',
    };
  }

  return {
    action: 'retry_or_fail',
    status: 'failed',
    blocker: null,
    escalation: null,
  };
}

/**
 * Determines whether a cached Codex thread should rotate (6 turns, 30m idle, or model change).
 *
 * @param {object | null} thread
 * @param {{ maxTurns?: number, idleMs?: number, targetModel?: string | null, nowMs?: number }} [options]
 * @returns {{ rotate: boolean, reason: string | null }}
 */
export function shouldRotateThread(
  thread,
  { maxTurns = 6, idleMs = 30 * 60 * 1000, targetModel = null, nowMs = Date.now() } = {},
) {
  if (!thread || typeof thread !== 'object') {
    return { rotate: false, reason: null };
  }

  if (targetModel && thread.model && thread.model !== targetModel) {
    return { rotate: true, reason: 'model_changed' };
  }

  const turns = Number(thread.turns ?? 0);
  if (Number.isFinite(maxTurns) && maxTurns > 0 && turns >= maxTurns) {
    return { rotate: true, reason: 'max_turns' };
  }

  const lastUsedRaw = thread.lastUsedAt ?? thread.updatedAt ?? thread.createdAt;
  if (lastUsedRaw !== undefined && lastUsedRaw !== null) {
    const lastUsedMs = typeof lastUsedRaw === 'number' ? lastUsedRaw : Date.parse(lastUsedRaw);
    if (Number.isFinite(lastUsedMs) && Number.isFinite(idleMs) && idleMs > 0) {
      if (nowMs - lastUsedMs >= idleMs) {
        return { rotate: true, reason: 'idle_timeout' };
      }
    }
  }

  return { rotate: false, reason: null };
}

/**
 * Builds a concise <= 10-line handoff card summarizing previous runs for lossless thread rotation.
 *
 * @param {Array<object | string>} previousRuns
 * @returns {string}
 */
export function buildHandoffCard(previousRuns = []) {
  if (!Array.isArray(previousRuns) || previousRuns.length === 0) {
    return '';
  }

  const recent = previousRuns.slice(-8);
  const lines = ['Previous turns summary (rotated thread handoff):'];

  for (const run of recent) {
    if (lines.length >= 10) break;
    if (typeof run === 'string') {
      const cleaned = run.replace(/\s+/g, ' ').trim().slice(0, 140);
      if (cleaned) lines.push(`- ${cleaned}`);
      continue;
    }
    if (!run || typeof run !== 'object') continue;

    const status = run.status || 'done';
    const files = Array.isArray(run.filesChanged) && run.filesChanged.length > 0
      ? ` [${run.filesChanged.slice(0, 4).join(', ')}${run.filesChanged.length > 4 ? ', ...' : ''}]`
      : '';
    const detail = String(run.summary || run.objective || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 100);
    lines.push(`- (${status})${files}${detail ? ` ${detail}` : ''}`);
  }

  return lines.slice(0, 10).join('\n');
}
