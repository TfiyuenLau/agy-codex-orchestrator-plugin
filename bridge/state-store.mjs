import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizePathForCompare } from './platform.mjs';

const RETRYABLE_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

export const DEFAULT_QUOTA_POLICY = Object.freeze({
  codexLowQuotaPct: 25,
  codexCriticalQuotaPct: 10,
  codexFallbackModel: null,
  codexFallbackEffort: 'high',
  agyLowQuotaPct: 25,
  agyFallbackSubagentModel: 'flash',
});

const AGY_FALLBACK_MODELS = ['flash', 'flash_lite', 'pro', 'inherit'];

function quotaPercent(value, previous, fallback, max) {
  const percent = Number.isFinite(value) ? value : Number.isFinite(previous) ? previous : fallback;
  return Math.max(1, Math.min(max, Math.round(percent)));
}

function quotaModel(value) {
  if (typeof value === 'string') return value.trim() || null;
  return value === null ? null : undefined;
}

function quotaEffort(value) {
  const effort = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return /^[a-z0-9_-]{1,32}$/.test(effort) ? effort : undefined;
}

export function normalizeQuotaPolicy(raw, base = DEFAULT_QUOTA_POLICY) {
  const defaults = DEFAULT_QUOTA_POLICY;
  const codexLowQuotaPct = quotaPercent(raw?.codexLowQuotaPct, base?.codexLowQuotaPct, defaults.codexLowQuotaPct, 80);
  const codexCriticalQuotaPct = quotaPercent(
    raw?.codexCriticalQuotaPct, base?.codexCriticalQuotaPct, defaults.codexCriticalQuotaPct, 50,
  );
  const agyFallbackSubagentModel = [raw?.agyFallbackSubagentModel, base?.agyFallbackSubagentModel]
    .find((model) => AGY_FALLBACK_MODELS.includes(model)) ?? defaults.agyFallbackSubagentModel;
  const model = quotaModel(raw?.codexFallbackModel);
  return {
    codexLowQuotaPct,
    codexCriticalQuotaPct: Math.min(codexCriticalQuotaPct, codexLowQuotaPct),
    codexFallbackModel: model !== undefined ? model : quotaModel(base?.codexFallbackModel) ?? defaults.codexFallbackModel,
    codexFallbackEffort: quotaEffort(raw?.codexFallbackEffort) ?? quotaEffort(base?.codexFallbackEffort) ?? defaults.codexFallbackEffort,
    agyLowQuotaPct: quotaPercent(raw?.agyLowQuotaPct, base?.agyLowQuotaPct, defaults.agyLowQuotaPct, 80),
    agyFallbackSubagentModel,
  };
}

function sleepSync(ms) {
  try {
    const sab = new SharedArrayBuffer(4);
    const arr = new Int32Array(sab);
    Atomics.wait(arr, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Short synchronous fallback
    }
  }
}

export function resolveDataDir(dataDir) {
  if (dataDir && typeof dataDir === 'string' && dataDir.trim()) {
    return path.resolve(dataDir.trim());
  }
  if (process.env.PLUGIN_DATA && process.env.PLUGIN_DATA.trim()) {
    return path.resolve(process.env.PLUGIN_DATA.trim());
  }
  return path.join(os.homedir(), '.gemini', 'config', 'plugins-data', 'codex-orchestrator');
}

export function sanitizeId(id) {
  const raw = String(id || 'default').trim();
  const safe = raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  if (!safe || safe === '.' || safe === '..') {
    return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
  }
  return safe;
}

/**
 * Atomic JSON file writer (temp file in same directory + rename) with Windows
 * EPERM/EBUSY retry handling.
 */
export function writeAtomicJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });

  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;

  try {
    fs.writeFileSync(tmpPath, serialized, 'utf8');

    let lastErr = null;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        fs.renameSync(tmpPath, filePath);
        return;
      } catch (err) {
        lastErr = err;
        if (!RETRYABLE_FS_CODES.has(err?.code)) {
          throw err;
        }
        sleepSync(10 * (attempt + 1));
      }
    }

    // Final Windows fallback if file is transiently locked by AV/indexer
    try {
      fs.copyFileSync(tmpPath, filePath);
      fs.rmSync(tmpPath, { force: true });
      return;
    } catch {
      throw lastErr;
    }
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}

function readJsonSafe(filePath, fallback = null) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function createStateStore(dataDir) {
  const rootDir = resolveDataDir(dataDir);
  const sessionsDir = path.join(rootDir, 'sessions');
  const activeJobsDir = path.join(rootDir, 'active-jobs');
  const runsDir = path.join(rootDir, 'runs');
  const worktreesDir = path.join(rootDir, 'worktrees');

  const configPath = path.join(rootDir, 'config.json');
  const threadsPath = path.join(rootDir, 'threads.json');
  const circuitPath = path.join(rootDir, 'circuit-state.json');
  const metricsPath = path.join(rootDir, 'metrics.jsonl');

  function ensureDirs() {
    fs.mkdirSync(rootDir, { recursive: true });
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.mkdirSync(activeJobsDir, { recursive: true });
    fs.mkdirSync(runsDir, { recursive: true });
    fs.mkdirSync(worktreesDir, { recursive: true });
  }

  function hashWorkspace(workspacePath) {
    const normalized = normalizePathForCompare(workspacePath || process.cwd());
    return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 12);
  }

  function getRunsDir() {
    fs.mkdirSync(runsDir, { recursive: true });
    return runsDir;
  }

  function getWorktreesDir() {
    fs.mkdirSync(worktreesDir, { recursive: true });
    return worktreesDir;
  }

  // --- Config ---
  function getConfig() {
    const defaults = {
      selectedModel: null,
      defaultEffort: process.env.CODEX_DEFAULT_EFFORT || 'auto',
      quotaPolicy: normalizeQuotaPolicy(),
      updatedAt: null,
    };
    const stored = readJsonSafe(configPath, null);
    if (!stored || typeof stored !== 'object') {
      return defaults;
    }
    return {
      ...defaults,
      ...stored,
      quotaPolicy: normalizeQuotaPolicy(stored?.quotaPolicy),
    };
  }

  function updateConfig(patch = {}) {
    ensureDirs();
    const current = getConfig();
    const next = {
      ...current,
      ...patch,
      quotaPolicy: normalizeQuotaPolicy(patch.quotaPolicy, current.quotaPolicy),
      updatedAt: new Date().toISOString(),
    };
    writeAtomicJson(configPath, next);
    return next;
  }

  // --- Sessions (per conversationId isolation) ---
  function getSessionPath(conversationId) {
    return path.join(sessionsDir, `${sanitizeId(conversationId)}.json`);
  }

  function getSession(conversationId) {
    if (!conversationId) return null;
    return readJsonSafe(getSessionPath(conversationId), null);
  }

  function setSession(conversationId, state) {
    ensureDirs();
    const next = {
      ...(state && typeof state === 'object' ? state : {}),
      conversationId: String(conversationId),
      updatedAt: new Date().toISOString(),
    };
    writeAtomicJson(getSessionPath(conversationId), next);
    return next;
  }

  // --- Active Jobs (per conversationId isolation; omitted aggregates all) ---
  function getActiveJobsPath(conversationId) {
    return path.join(activeJobsDir, `${sanitizeId(conversationId)}.json`);
  }

  function readJobListFile(filePath) {
    const data = readJsonSafe(filePath, null);
    if (Array.isArray(data)) return data;
    if (data && Array.isArray(data.jobs)) return data.jobs;
    return [];
  }

  function getActiveJobs(conversationId) {
    if (conversationId !== undefined && conversationId !== null && conversationId !== '') {
      return readJobListFile(getActiveJobsPath(conversationId));
    }

    if (!fs.existsSync(activeJobsDir)) return [];
    const aggregated = [];
    for (const entry of fs.readdirSync(activeJobsDir)) {
      if (!entry.endsWith('.json')) continue;
      const list = readJobListFile(path.join(activeJobsDir, entry));
      for (const job of list) {
        aggregated.push(job);
      }
    }
    aggregated.sort((a, b) => {
      const ta = Date.parse(a?.startedAt || a?.updatedAt || 0) || 0;
      const tb = Date.parse(b?.startedAt || b?.updatedAt || 0) || 0;
      return tb - ta;
    });
    return aggregated;
  }

  function upsertActiveJob(job) {
    if (!job || !job.jobId) {
      throw new Error('upsertActiveJob requires a job object with jobId');
    }
    ensureDirs();
    const convId = job.conversationId || 'default';
    const filePath = getActiveJobsPath(convId);
    const list = readJobListFile(filePath);
    const now = new Date().toISOString();
    const record = {
      ...job,
      conversationId: convId,
      startedAt: job.startedAt || now,
      updatedAt: now,
    };

    const idx = list.findIndex((item) => item && item.jobId === job.jobId);
    if (idx >= 0) {
      list[idx] = { ...list[idx], ...record };
    } else {
      list.push(record);
    }
    writeAtomicJson(filePath, list);
    return idx >= 0 ? list[idx] : record;
  }

  function removeActiveJob(conversationId, jobId) {
    if (!jobId) return false;
    let removed = false;

    const removeFromFile = (filePath) => {
      const list = readJobListFile(filePath);
      const next = list.filter((item) => item && item.jobId !== jobId);
      if (next.length !== list.length) {
        removed = true;
        if (next.length === 0) {
          try {
            fs.rmSync(filePath, { force: true });
          } catch {
            writeAtomicJson(filePath, []);
          }
        } else {
          writeAtomicJson(filePath, next);
        }
      }
    };

    if (conversationId) {
      const targetPath = getActiveJobsPath(conversationId);
      if (fs.existsSync(targetPath)) {
        removeFromFile(targetPath);
      }
    }

    // Fallback scan if not found under given conversationId or conversationId omitted
    if (!removed && fs.existsSync(activeJobsDir)) {
      for (const entry of fs.readdirSync(activeJobsDir)) {
        if (!entry.endsWith('.json')) continue;
        removeFromFile(path.join(activeJobsDir, entry));
      }
    }

    return removed;
  }

  // --- Threads ---
  function readThreadsMap() {
    const raw = readJsonSafe(threadsPath, null);
    if (!raw || typeof raw !== 'object') return {};
    if (raw.threads && typeof raw.threads === 'object' && !Array.isArray(raw.threads)) {
      return raw.threads;
    }
    if (!Array.isArray(raw)) {
      const map = {};
      for (const [k, v] of Object.entries(raw)) {
        if (v && typeof v === 'object' && ('threadId' in v || 'scopeKey' in v)) {
          map[k] = v;
        }
      }
      return map;
    }
    return {};
  }

  function writeThreadsMap(map) {
    ensureDirs();
    writeAtomicJson(threadsPath, {
      threads: map,
      updatedAt: new Date().toISOString(),
    });
  }

  function getThreads() {
    const map = readThreadsMap();
    return Object.values(map).sort((a, b) => {
      const ta = Date.parse(a?.lastUsedAt || a?.updatedAt || 0) || 0;
      const tb = Date.parse(b?.lastUsedAt || b?.updatedAt || 0) || 0;
      return tb - ta;
    });
  }

  function buildThreadKey(workspaceHash, scopeKey, conversationId = null) {
    if (!workspaceHash) return String(scopeKey);
    const convPart =
      typeof conversationId === 'string' && conversationId.trim()
        ? sanitizeId(conversationId.trim())
        : null;
    return convPart
      ? `${workspaceHash}:${convPart}:${scopeKey}`
      : `${workspaceHash}:${scopeKey}`;
  }

  function getThread(workspaceHash, scopeKey, conversationId = null) {
    const map = readThreadsMap();
    if (scopeKey !== undefined) {
      const compositeKey = buildThreadKey(workspaceHash, scopeKey, conversationId);
      if (map[compositeKey]) return map[compositeKey];
      const hasConv = typeof conversationId === 'string' && conversationId.trim().length > 0;
      // Fallback lookup by matching fields (strictly scoped to conversationId when provided)
      for (const entry of Object.values(map)) {
        if (entry.workspaceHash !== workspaceHash || entry.scopeKey !== scopeKey) continue;
        if (hasConv) {
          if (entry.conversationId === conversationId.trim()) return entry;
        } else if (!entry.conversationId) {
          return entry;
        }
      }
      return null;
    }

    // Single-argument lookup by composite key or scopeKey
    const keyOrScope = workspaceHash;
    if (map[keyOrScope]) return map[keyOrScope];
    for (const entry of Object.values(map)) {
      if (entry.scopeKey === keyOrScope || entry.threadId === keyOrScope) {
        return entry;
      }
    }
    return null;
  }

  function upsertThread(entry) {
    if (!entry || (!entry.key && !entry.scopeKey)) {
      throw new Error('upsertThread requires scopeKey or key');
    }
    const map = readThreadsMap();
    const convId =
      typeof entry.conversationId === 'string' && entry.conversationId.trim()
        ? entry.conversationId.trim()
        : null;
    const key =
      entry.key ||
      buildThreadKey(entry.workspaceHash, entry.scopeKey, convId);
    const existing = map[key] || {};
    const now = new Date().toISOString();

    const totalInputTokens = entry.totalInputTokens ?? existing.totalInputTokens ?? 0;
    const totalCachedInputTokens =
      entry.totalCachedInputTokens ?? existing.totalCachedInputTokens ?? 0;
    const computedHitRate =
      totalInputTokens > 0
        ? Math.min(1, Math.max(0, totalCachedInputTokens / totalInputTokens))
        : (entry.cacheHitRate ?? existing.cacheHitRate ?? null);

    const merged = {
      ...existing,
      ...entry,
      ...(convId ? { conversationId: convId } : {}),
      key,
      turns: entry.turns ?? existing.turns ?? 0,
      totalInputTokens,
      totalCachedInputTokens,
      cacheHitRate: computedHitRate,
      createdAt: existing.createdAt || entry.createdAt || now,
      lastUsedAt: entry.lastUsedAt || now,
      updatedAt: now,
    };

    map[key] = merged;
    writeThreadsMap(map);
    return merged;
  }

  function resetThread(scopeKeyOrKey) {
    if (!scopeKeyOrKey) return 0;
    const map = readThreadsMap();
    let removed = 0;

    if (scopeKeyOrKey === '*' || scopeKeyOrKey === 'all') {
      removed = Object.keys(map).length;
      if (removed > 0) writeThreadsMap({});
      return removed;
    }

    for (const [k, v] of Object.entries(map)) {
      if (k === scopeKeyOrKey || v?.scopeKey === scopeKeyOrKey || v?.threadId === scopeKeyOrKey) {
        delete map[k];
        removed += 1;
      }
    }
    if (removed > 0) {
      writeThreadsMap(map);
    }
    return removed;
  }

  // --- Circuit State ---
  function getCircuitState() {
    const defaultState = {
      status: 'ready',
      cooldownUntil: null,
      lastError: null,
      updatedAt: null,
    };
    const stored = readJsonSafe(circuitPath, null);
    if (!stored || typeof stored !== 'object') {
      return defaultState;
    }

    if (stored.status === 'cooldown' && stored.cooldownUntil) {
      const untilMs =
        typeof stored.cooldownUntil === 'number'
          ? stored.cooldownUntil
          : Date.parse(stored.cooldownUntil);
      if (Number.isFinite(untilMs) && Date.now() >= untilMs) {
        return clearCooldown();
      }
    }

    return {
      ...defaultState,
      ...stored,
    };
  }

  function tripCooldown(cooldownSec = 1200, reason = 'Rate limited') {
    ensureDirs();
    const sec = Number.isFinite(Number(cooldownSec)) ? Math.max(0, Number(cooldownSec)) : 1200;
    const now = Date.now();
    const next = {
      status: 'cooldown',
      cooldownUntil: new Date(now + sec * 1000).toISOString(),
      lastError: reason ? String(reason) : 'Rate limited',
      updatedAt: new Date(now).toISOString(),
    };
    writeAtomicJson(circuitPath, next);
    return next;
  }

  function clearCooldown() {
    ensureDirs();
    const next = {
      status: 'ready',
      cooldownUntil: null,
      lastError: null,
      updatedAt: new Date().toISOString(),
    };
    writeAtomicJson(circuitPath, next);
    return next;
  }

  // --- Metrics JSONL ---
  function appendMetric(record) {
    ensureDirs();
    const now = Date.now();
    const entry = {
      timestamp: now,
      isoTime: new Date(now).toISOString(),
      ...(record && typeof record === 'object' ? record : { value: record }),
    };
    fs.appendFileSync(metricsPath, `${JSON.stringify(entry)}\n`, 'utf8');
    return entry;
  }

  function readMetrics({ sinceMs, windowMs } = {}) {
    if (!fs.existsSync(metricsPath)) return [];
    let raw;
    try {
      raw = fs.readFileSync(metricsPath, 'utf8');
    } catch {
      return [];
    }

    const cutoff =
      sinceMs !== undefined && sinceMs !== null
        ? Number(sinceMs)
        : windowMs !== undefined && windowMs !== null
          ? Date.now() - Number(windowMs)
          : null;

    const results = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (cutoff !== null && Number.isFinite(cutoff)) {
          const ts =
            typeof parsed.timestamp === 'number'
              ? parsed.timestamp
              : Date.parse(parsed.timestamp || parsed.isoTime || 0);
          if (!Number.isFinite(ts) || ts < cutoff) continue;
        }
        results.push(parsed);
      } catch {
        // Ignore corrupted partial lines
      }
    }
    return results;
  }

  return {
    dataDir: rootDir,
    ensureDirs,
    writeAtomicJson,
    getConfig,
    updateConfig,
    getSession,
    setSession,
    getActiveJobs,
    upsertActiveJob,
    removeActiveJob,
    getThreads,
    getThread,
    upsertThread,
    resetThread,
    getCircuitState,
    tripCooldown,
    clearCooldown,
    appendMetric,
    readMetrics,
    getRunsDir,
    getWorktreesDir,
    hashWorkspace,
  };
}
