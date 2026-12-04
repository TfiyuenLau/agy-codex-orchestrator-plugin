import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAppServerDriver } from './app-server-driver.mjs';
import { createExecJsonDriver } from './exec-json-driver.mjs';

export function describeEfforts(supportedReasoningEfforts) {
  const labels = new Map([
    ['low', 'Low'],
    ['medium', 'Med'],
    ['high', 'High'],
    ['xhigh', 'XHigh'],
    ['max', 'Max'],
    ['ultra', 'Ultra'],
    ['minimal', 'Min'],
    ['none', 'None'],
  ]);
  const efforts = Array.isArray(supportedReasoningEfforts)
    ? supportedReasoningEfforts.filter((entry) => typeof entry?.reasoningEffort === 'string' && entry.reasoningEffort)
    : [];
  return (efforts.length ? efforts : ['low', 'medium', 'high'].map((reasoningEffort) => ({ reasoningEffort })))
    .map(({ reasoningEffort: id, description }) => ({
      id,
      label: labels.get(id) ?? (id[0].toUpperCase() + id.slice(1)),
      description: typeof description === 'string' ? description : '',
    }));
}

export class RateLimitError extends Error {
  constructor(message = 'Codex CLI rate limit reached (429).', options = {}) {
    super(message);
    this.name = 'RateLimitError';
    this.code = 'RATE_LIMITED';
    this.retryAfterSec =
      typeof options.retryAfterSec === 'number' && Number.isFinite(options.retryAfterSec)
        ? Math.max(0, Math.round(options.retryAfterSec))
        : null;
    this.details = options.details ?? null;
  }
}

export class ProtocolIncompatibleError extends Error {
  constructor(message = 'Codex app-server protocol incompatible.', options = {}) {
    super(message);
    this.name = 'ProtocolIncompatibleError';
    this.code = 'PROTOCOL_INCOMPATIBLE';
    this.cause = options.cause;
  }
}

export class DriverUnavailableError extends Error {
  constructor(message = 'Codex CLI driver unavailable.', options = {}) {
    super(message);
    this.name = 'DriverUnavailableError';
    this.code = 'DRIVER_UNAVAILABLE';
    this.cause = options.cause;
  }
}

const RATE_LIMIT_ERROR_CODES = new Set([
  'rateLimitExceeded',
  'usageLimitExceeded',
  'serverOverloaded',
  'policyCapacityUnavailable',
  'sessionBudgetExceeded',
  'apiKeySpendLimitExceeded',
  'projectSpendLimitExceeded',
  'organizationSpendLimitExceeded',
]);

const RATE_LIMIT_TEXT_RE =
  /\b429\b|rate[\s_-]?limit|usage[\s_-]?limit|too many requests|quota[\s_-]?exceeded|capacity.*exhausted|exhausted.*capacity|retry[\s_-]?after/i;

export function isRateLimitSignal(errOrText, codexErrorInfo = null) {
  if (errOrText instanceof RateLimitError || errOrText?.code === 'RATE_LIMITED') {
    return true;
  }
  const info = codexErrorInfo ?? errOrText?.codexErrorInfo ?? null;
  if (typeof info === 'string' && RATE_LIMIT_ERROR_CODES.has(info)) {
    return true;
  }
  if (info && typeof info === 'object') {
    for (const val of Object.values(info)) {
      if (val && typeof val === 'object' && Number(val.httpStatusCode) === 429) {
        return true;
      }
    }
    if (Number(info.httpStatusCode) === 429) {
      return true;
    }
  }
  const text =
    typeof errOrText === 'string'
      ? errOrText
      : [errOrText?.message, errOrText?.additionalDetails, errOrText?.details]
          .filter((v) => typeof v === 'string')
          .join(' ');
  return Boolean(text && RATE_LIMIT_TEXT_RE.test(text));
}

function toFiniteNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function normalizeWindow(win, nowMs = Date.now()) {
  if (!win || typeof win !== 'object') {
    return { usedPercent: null, resetsInSec: null };
  }
  const rawUsed = toFiniteNumber(win.usedPercent ?? win.used_percent);
  const usedPercent =
    rawUsed === null ? null : Math.max(0, Math.min(100, Math.round(rawUsed * 10) / 10));

  let resetsInSec = toFiniteNumber(win.resetsInSec ?? win.resets_in_sec);
  if (resetsInSec === null) {
    const resetsAt = toFiniteNumber(win.resetsAt ?? win.resets_at);
    if (resetsAt !== null) {
      // Unix timestamps > 1e12 are in milliseconds; otherwise seconds.
      const resetsAtMs = resetsAt > 1e12 ? resetsAt : resetsAt * 1000;
      resetsInSec = Math.max(0, Math.round((resetsAtMs - nowMs) / 1000));
    }
  } else {
    resetsInSec = Math.max(0, Math.round(resetsInSec));
  }

  return { usedPercent, resetsInSec };
}

export function normalizeRateLimits(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object') return null;

  // Already normalized shape
  if (raw.source === 'official' && (raw.fiveHour || raw.weekly)) {
    const fiveHour = normalizeWindow(raw.fiveHour, nowMs);
    const weekly = normalizeWindow(raw.weekly, nowMs);
    if (fiveHour.usedPercent === null && weekly.usedPercent === null) return null;
    return { source: 'official', fiveHour, weekly };
  }

  // Unwrap GetAccountRateLimitsResponse or AccountRateLimitsUpdatedNotification
  const snapshot = raw.rateLimits ?? raw.rate_limits ?? raw;
  if (!snapshot || typeof snapshot !== 'object') return null;

  const primary = snapshot.primary ?? null;
  const secondary = snapshot.secondary ?? null;

  let fiveHourRaw = snapshot.fiveHour ?? snapshot.five_hour ?? null;
  let weeklyRaw = snapshot.weekly ?? snapshot.sevenDay ?? snapshot.seven_day ?? null;

  if (!fiveHourRaw && !weeklyRaw && (primary || secondary)) {
    const candidates = [primary, secondary].filter(Boolean);
    for (const win of candidates) {
      const mins = toFiniteNumber(win.windowDurationMins ?? win.window_duration_mins);
      if (mins !== null) {
        if (mins <= 720 && !fiveHourRaw) {
          fiveHourRaw = win;
        } else if (mins > 720 && !weeklyRaw) {
          weeklyRaw = win;
        }
      }
    }
    if (!fiveHourRaw && primary && primary !== weeklyRaw) {
      fiveHourRaw = primary;
    }
    if (!weeklyRaw && secondary && secondary !== fiveHourRaw) {
      weeklyRaw = secondary;
    }
  }

  const fiveHour = normalizeWindow(fiveHourRaw, nowMs);
  const weekly = normalizeWindow(weeklyRaw, nowMs);

  if (
    fiveHour.usedPercent === null &&
    fiveHour.resetsInSec === null &&
    weekly.usedPercent === null &&
    weekly.resetsInSec === null
  ) {
    return null;
  }

  return {
    source: 'official',
    fiveHour,
    weekly,
  };
}

export function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') {
    return { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  }
  const inputTokens = Math.max(0, Math.round(toFiniteNumber(raw.inputTokens ?? raw.input_tokens) ?? 0));
  const cachedInputTokens = Math.max(
    0,
    Math.round(toFiniteNumber(raw.cachedInputTokens ?? raw.cached_input_tokens) ?? 0),
  );
  const outputTokens = Math.max(
    0,
    Math.round(toFiniteNumber(raw.outputTokens ?? raw.output_tokens) ?? 0),
  );
  return { inputTokens, cachedInputTokens, outputTokens };
}

/**
 * Compliance note: ONLY reads `~/.codex/config.toml` (or `$CODEX_HOME/config.toml`)
 * to discover the user's configured default model name. NEVER reads `auth.json`.
 */
export function readConfiguredDefaultModel(env = process.env) {
  try {
    const codexHome = env?.CODEX_HOME || path.join(os.homedir(), '.codex');
    const configPath = path.join(codexHome, 'config.toml');
    if (!fs.existsSync(configPath)) return null;
    const raw = fs.readFileSync(configPath, 'utf8');
    // Only match top-level `model = "..."` before the first `[table]` header.
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      if (trimmed.startsWith('[')) break;
      const match = /^model\s*=\s*["']([^"']+)["']/.exec(trimmed);
      if (match && match[1]) {
        return match[1].trim();
      }
    }
  } catch {
    // Best-effort read only.
  }
  return null;
}

export function buildEnvWithExtraPath(env = process.env, extraPath = null) {
  const nextEnv = { ...env };
  if (!extraPath || typeof extraPath !== 'string' || !extraPath.trim()) {
    return nextEnv;
  }
  const sep = process.platform === 'win32' ? ';' : ':';
  const pathKey =
    Object.keys(nextEnv).find((k) => k.toLowerCase() === 'path') ||
    (process.platform === 'win32' ? 'Path' : 'PATH');
  const existing = nextEnv[pathKey] || '';
  const parts = existing.split(sep).filter(Boolean);
  if (!parts.includes(extraPath)) {
    nextEnv[pathKey] = existing ? `${extraPath}${sep}${existing}` : extraPath;
  }
  return nextEnv;
}

function truncateText(text, maxLen = 72) {
  if (!text) return '';
  const single = String(text).replace(/\s+/g, ' ').trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, maxLen - 1)}…`;
}

function inferCommandPhase(cmd) {
  if (!cmd) return 'executing';
  if (/\b(test|vitest|jest|pytest|mocha|ava|cargo\s+test|go\s+test|node\s+--test|npm\s+test|pnpm\s+test)\b/i.test(cmd)) {
    return 'testing';
  }
  if (/\b(lint|eslint|tsc|typecheck|ruff|mypy|flake8|check|build|verify)\b/i.test(cmd)) {
    return 'verifying';
  }
  return 'executing';
}

export function summarizeActivityFromItem(item) {
  if (!item || typeof item !== 'object') return null;
  const type = item.type;

  if (type === 'commandExecution' || type === 'command_execution') {
    const actions = Array.isArray(item.commandActions) ? item.commandActions : [];
    const firstAction = actions[0];
    if (firstAction?.type === 'read' && firstAction.path) {
      return { phase: 'reading', liveActivity: `Reading ${path.basename(firstAction.path)}` };
    }
    if (firstAction?.type === 'search') {
      return {
        phase: 'reading',
        liveActivity: truncateText(`Searching ${firstAction.query || firstAction.path || 'workspace'}`),
      };
    }
    if (firstAction?.type === 'listFiles') {
      return {
        phase: 'reading',
        liveActivity: truncateText(`Listing ${firstAction.path || 'files'}`),
      };
    }
    const cmd = item.command || '';
    return {
      phase: inferCommandPhase(cmd),
      liveActivity: truncateText(cmd ? `Running ${cmd}` : 'Running command'),
    };
  }

  if (type === 'fileChange' || type === 'file_change') {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    if (changes.length === 1 && changes[0]?.path) {
      return { phase: 'editing', liveActivity: `Editing ${path.basename(changes[0].path)}` };
    }
    if (changes.length > 1) {
      return { phase: 'editing', liveActivity: `Editing ${changes.length} files` };
    }
    return { phase: 'editing', liveActivity: 'Editing files' };
  }

  if (type === 'reasoning') {
    const summaryArr = Array.isArray(item.summary) ? item.summary : [];
    const heading = summaryArr.length > 0 ? summaryArr[summaryArr.length - 1] : '';
    return {
      phase: 'thinking',
      liveActivity: truncateText(heading || 'Reasoning'),
    };
  }

  if (type === 'mcpToolCall' || type === 'mcp_tool_call') {
    const label = [item.server, item.tool].filter(Boolean).join('/');
    return {
      phase: 'executing',
      liveActivity: truncateText(label ? `Calling ${label}` : 'Calling tool'),
    };
  }

  if (type === 'agentMessage' || type === 'agent_message') {
    return { phase: 'finalizing', liveActivity: 'Composing response' };
  }

  return null;
}

function shouldFallbackToExec(err) {
  if (!err) return false;
  if (err instanceof RateLimitError || err.code === 'RATE_LIMITED') return false;
  if (err.name === 'AbortError' || err.code === 'ABORT_ERR') return false;
  if (err instanceof ProtocolIncompatibleError || err.code === 'PROTOCOL_INCOMPATIBLE') return true;
  if (err instanceof DriverUnavailableError || err.code === 'DRIVER_UNAVAILABLE') return true;
  if (err.code === 'ENOENT' || err.code === 'EPIPE' || err.code === 'ERR_IPC_CHANNEL_CLOSED') return true;
  if (err.rpcCode === -32601) return true;
  if (err.isInitError || err.isTransportError) return true;
  return false;
}

function normalizeTurnResult(result, fallbackThreadId, driverUsed) {
  return {
    threadId: result?.threadId ?? fallbackThreadId ?? null,
    assistantText: typeof result?.assistantText === 'string' ? result.assistantText : '',
    usage: normalizeUsage(result?.usage),
    rateLimits: normalizeRateLimits(result?.rateLimits) ?? null,
    eventsCount: Number(result?.eventsCount) || 0,
    interrupted: Boolean(result?.interrupted),
    driverUsed: result?.driverUsed || driverUsed,
  };
}

export function createDriverManager({
  stateStore = null,
  env = process.env,
  primaryDriver = null,
  fallbackDriver = null,
} = {}) {
  const primary = primaryDriver || createAppServerDriver({ env });
  const fallback = fallbackDriver || createExecJsonDriver({ env });

  const primaryName = primary.name || 'app-server';
  const fallbackName = fallback.name || 'exec-json';

  let activeDriverName = primaryName;
  let fallbackActive = false;
  let lastError = null;
  let cachedVersion = null;
  const threadOwner = new Map(); // threadId -> 'primary' | 'fallback'

  function activateFallback(err) {
    fallbackActive = true;
    activeDriverName = fallbackName;
    lastError = err?.message || String(err || 'app-server unavailable; fell back to exec-json');
  }

  function getActiveDriverName() {
    return activeDriverName;
  }

  async function getStatus() {
    if (!fallbackActive) {
      try {
        const status = await primary.getStatus();
        if (status && status.status !== 'unavailable') {
          activeDriverName = primaryName;
          cachedVersion = status.version || cachedVersion;
          return {
            active: primaryName,
            status: status.status || 'ready',
            version: cachedVersion,
            lastError: status.lastError ?? lastError,
          };
        }
        activateFallback(new ProtocolIncompatibleError(status?.lastError || 'app-server unavailable'));
      } catch (err) {
        if (isRateLimitSignal(err)) {
          return {
            active: primaryName,
            status: 'degraded',
            version: cachedVersion,
            lastError: err.message,
          };
        }
        activateFallback(err);
      }
    }

    try {
      const fbStatus = await fallback.getStatus();
      if (fbStatus && fbStatus.status !== 'unavailable') {
        activeDriverName = fallbackName;
        cachedVersion = fbStatus.version || cachedVersion;
        return {
          active: fallbackName,
          status: fallbackActive ? 'degraded' : fbStatus.status || 'ready',
          version: cachedVersion,
          lastError: lastError || fbStatus.lastError || null,
        };
      }
      activeDriverName = 'unavailable';
      lastError = fbStatus?.lastError || lastError || 'Codex CLI is not installed or unavailable.';
      return {
        active: 'unavailable',
        status: 'unavailable',
        version: null,
        lastError,
      };
    } catch (err) {
      activeDriverName = 'unavailable';
      lastError = err?.message || lastError || 'Codex CLI is unavailable.';
      return {
        active: 'unavailable',
        status: 'unavailable',
        version: null,
        lastError,
      };
    }
  }

  async function getAuthStatus() {
    if (!fallbackActive) {
      try {
        const res = await primary.getAuthStatus();
        return {
          signedIn: Boolean(res?.signedIn),
          mode: res?.mode ?? null,
          accountEmail: res?.accountEmail ?? null,
        };
      } catch (err) {
        if (!shouldFallbackToExec(err)) {
          throw err;
        }
        activateFallback(err);
      }
    }

    try {
      const res = await fallback.getAuthStatus();
      return {
        signedIn: Boolean(res?.signedIn),
        mode: res?.mode ?? null,
        accountEmail: res?.accountEmail ?? null,
      };
    } catch {
      return { signedIn: false, mode: null, accountEmail: null };
    }
  }

  async function startLogin(options = {}) {
    const auth = await getAuthStatus();
    if (auth.signedIn) {
      return {
        started: false,
        alreadySignedIn: true,
        authUrl: null,
        deviceCode: null,
        message: 'Codex CLI is already signed in.',
      };
    }

    if (!fallbackActive) {
      try {
        return await primary.startLogin(options);
      } catch (err) {
        if (!shouldFallbackToExec(err)) {
          throw err;
        }
        activateFallback(err);
      }
    }

    return await fallback.startLogin(options);
  }

  async function listModels() {
    if (!fallbackActive) {
      try {
        const res = await primary.listModels();
        const available = Array.isArray(res?.available) ? res.available : [];
        const defaultModel =
          res?.defaultModel ||
          available.find((m) => m.isDefault)?.id ||
          readConfiguredDefaultModel(env) ||
          available[0]?.id ||
          null;
        return { available, defaultModel };
      } catch (err) {
        if (!shouldFallbackToExec(err)) {
          throw err;
        }
        activateFallback(err);
      }
    }

    try {
      const res = await fallback.listModels();
      const available = Array.isArray(res?.available) ? res.available : [];
      const defaultModel =
        res?.defaultModel ||
        available.find((m) => m.isDefault)?.id ||
        readConfiguredDefaultModel(env) ||
        available[0]?.id ||
        null;
      return { available, defaultModel };
    } catch {
      const configured = readConfiguredDefaultModel(env);
      return {
        available: configured ? [{
          id: configured, label: configured, isDefault: true,
          defaultReasoningEffort: null, supportedEfforts: describeEfforts(),
        }] : [],
        defaultModel: configured,
      };
    }
  }

  async function getRateLimits() {
    if (!fallbackActive) {
      try {
        const limits = await primary.getRateLimits();
        return normalizeRateLimits(limits);
      } catch (err) {
        if (shouldFallbackToExec(err)) {
          activateFallback(err);
        } else {
          return null;
        }
      }
    }

    try {
      const limits = await fallback.getRateLimits();
      return normalizeRateLimits(limits);
    } catch {
      return null;
    }
  }

  async function runTurn(params) {
    const { threadId, signal } = params;
    if (signal?.aborted) {
      return normalizeTurnResult({ interrupted: true }, threadId, activeDriverName);
    }

    if (!fallbackActive) {
      try {
        const result = await primary.runTurn(params);
        const normalized = normalizeTurnResult(result, threadId, primaryName);
        if (normalized.threadId) {
          threadOwner.set(normalized.threadId, 'primary');
        }
        activeDriverName = primaryName;
        return normalized;
      } catch (err) {
        if (isRateLimitSignal(err)) {
          const rlErr =
            err instanceof RateLimitError
              ? err
              : new RateLimitError(err?.message || 'Codex rate limit reached (429).', {
                  details: err?.details ?? null,
                });
          lastError = rlErr.message;
          throw rlErr;
        }
        if (signal?.aborted || err?.name === 'AbortError') {
          return normalizeTurnResult({ interrupted: true }, threadId, primaryName);
        }
        if (!shouldFallbackToExec(err)) {
          lastError = err?.message || String(err);
          throw err;
        }
        activateFallback(err);
        process.stderr.write(
          `[codex-driver] app-server fallback to exec-json: ${lastError}\n`,
        );
      }
    }

    try {
      const result = await fallback.runTurn(params);
      const normalized = normalizeTurnResult(result, threadId, fallbackName);
      if (normalized.threadId) {
        threadOwner.set(normalized.threadId, 'fallback');
      }
      activeDriverName = fallbackName;
      return normalized;
    } catch (err) {
      if (isRateLimitSignal(err)) {
        const rlErr =
          err instanceof RateLimitError
            ? err
            : new RateLimitError(err?.message || 'Codex rate limit reached (429).', {
                details: err?.details ?? null,
              });
        lastError = rlErr.message;
        throw rlErr;
      }
      if (signal?.aborted || err?.name === 'AbortError') {
        return normalizeTurnResult({ interrupted: true }, threadId, fallbackName);
      }
      lastError = err?.message || String(err);
      throw err;
    }
  }

  async function interruptTurn(threadId) {
    const owner = threadId ? threadOwner.get(threadId) : null;
    if (owner === 'fallback') {
      return Boolean(await fallback.interruptTurn(threadId));
    }
    if (owner === 'primary') {
      return Boolean(await primary.interruptTurn(threadId));
    }
    let interrupted = false;
    if (!fallbackActive) {
      try {
        interrupted = Boolean(await primary.interruptTurn(threadId));
      } catch {
        // ignore
      }
    }
    if (!interrupted) {
      try {
        interrupted = Boolean(await fallback.interruptTurn(threadId));
      } catch {
        // ignore
      }
    }
    return interrupted;
  }

  async function dispose() {
    const tasks = [];
    if (typeof primary.dispose === 'function') {
      tasks.push(Promise.resolve(primary.dispose()).catch(() => {}));
    }
    if (typeof fallback.dispose === 'function') {
      tasks.push(Promise.resolve(fallback.dispose()).catch(() => {}));
    }
    await Promise.all(tasks);
    threadOwner.clear();
  }

  // Expose stateStore reference quietly if needed by diagnostics, without unused lint noise.
  void stateStore;

  return {
    getActiveDriverName,
    getStatus,
    getAuthStatus,
    startLogin,
    listModels,
    getRateLimits,
    runTurn,
    interruptTurn,
    dispose,
  };
}
