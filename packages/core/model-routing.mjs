/**
 * Dynamic, future-proof model routing helpers shared by bridge, CLI, and gemini-gateway.
 * Pure Node ESM with zero external dependencies and zero hardcoded model version lists.
 */

export const ROUTING_PROFILES = Object.freeze(['balanced', 'quality', 'saver']);
export const DEFAULT_ROUTING_PROFILE = 'balanced';

export const EFFORT_ORDER = Object.freeze([
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent',
]);

export const MIN_SUBAGENT_EFFORT = 'medium';

export const AGY_RECOMMENDED_MODELS = Object.freeze({
  general: 'flash',
  lightweight: 'flash_lite',
  advanced: 'inherit',
  preferredCliModels: Object.freeze(['gemini-4-hydrogen-high', 'gemini-4-neon-high']),
  avoidedFamilies: Object.freeze(['carbon']),
});

/**
 * Normalizes a routing profile string into 'balanced' | 'quality' | 'saver'.
 *
 * @param {string | null | undefined} raw
 * @param {string} [fallback]
 * @returns {'balanced' | 'quality' | 'saver'}
 */
export function normalizeRoutingProfile(raw, fallback = DEFAULT_ROUTING_PROFILE) {
  const safeFallback = ROUTING_PROFILES.includes(fallback) ? fallback : DEFAULT_ROUTING_PROFILE;
  if (typeof raw !== 'string') return safeFallback;
  const normalized = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (normalized === 'balanced' || normalized === 'default' || normalized === 'auto') return 'balanced';
  if (normalized === 'quality' || normalized === 'quality_first' || normalized === 'max') return 'quality';
  if (normalized === 'saver' || normalized === 'quota_saver' || normalized === 'eco') return 'saver';
  return safeFallback;
}

/**
 * Parses numeric version segments from a model ID (e.g. `gpt-6.3-astra` -> `[6, 3]`).
 *
 * @param {string | null | undefined} id
 * @returns {number[]}
 */
export function parseModelVersion(id) {
  const match = String(id || '').match(/(\d+(?:\.\d+)*)/);
  if (!match) return [0];
  return match[1].split('.').map((part) => Number.parseInt(part, 10) || 0);
}

function compareVersionsDesc(a, b) {
  const va = parseModelVersion(a?.id ?? a);
  const vb = parseModelVersion(b?.id ?? b);
  const len = Math.max(va.length, vb.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (vb[i] || 0) - (va[i] || 0);
    if (diff !== 0) return diff;
  }
  return String(a?.id ?? a).localeCompare(String(b?.id ?? b));
}

/**
 * Finds the highest-version model matching a Codex family token (e.g. 'sol' or 'astra')
 * from a live `models.available` catalog.
 *
 * @param {Array<{ id: string }>} available
 * @param {string} family
 * @returns {object | null}
 */
export function findLatestCodexFamily(available, family) {
  if (!Array.isArray(available) || !available.length || !family) return null;
  const token = String(family).trim().toLowerCase();
  const re = new RegExp(`(?:^|[-_\\s])${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[-_\\s])`, 'i');
  const matches = available.filter((m) => m && typeof m.id === 'string' && re.test(m.id));
  if (!matches.length) return null;
  matches.sort(compareVersionsDesc);
  return matches[0];
}

/**
 * Prefers the latest Astra, then the latest Sol when a caller omits `model`.
 * Falls back to the CLI default, then the first available model.
 *
 * @param {Array<{ id: string }>} available
 * @param {string | null | undefined} [cliDefaultModel]
 * @returns {string | null}
 */
export function resolveDefaultCodexModel(available = [], cliDefaultModel = null) {
  const latestAstra = findLatestCodexFamily(available, 'astra');
  if (latestAstra?.id) return latestAstra.id;
  const latestSol = findLatestCodexFamily(available, 'sol');
  if (latestSol?.id) return latestSol.id;
  if (typeof cliDefaultModel === 'string' && cliDefaultModel.trim()) return cliDefaultModel.trim();
  return available.find((m) => m && typeof m.id === 'string')?.id ?? null;
}

/**
 * Enforces the minimum subagent reasoning effort floor (`>= medium`).
 * Maps omitted, `'auto'`, `'none'`, or `'low'` up to `'medium'` (or the lowest
 * supported effort at or above `'medium'`).
 *
 * @param {string | null | undefined} requestedEffort
 * @param {Array<string | { id: string }>} [supportedEfforts]
 * @returns {string}
 */
export function enforceMinimumEffort(requestedEffort, supportedEfforts = []) {
  const supported = Array.isArray(supportedEfforts)
    ? supportedEfforts.map((e) => (typeof e === 'string' ? e : e?.id)).filter(Boolean)
    : [];
  const raw = typeof requestedEffort === 'string' ? requestedEffort.trim().toLowerCase() : '';
  const minIdx = EFFORT_ORDER.indexOf(MIN_SUBAGENT_EFFORT);
  const rawIdx = EFFORT_ORDER.indexOf(raw);

  // Determine target effort at or above minimum floor
  let target = raw && raw !== 'auto' && raw !== 'none' && raw !== 'low' ? raw : MIN_SUBAGENT_EFFORT;
  if (rawIdx >= 0 && rawIdx < minIdx) {
    target = MIN_SUBAGENT_EFFORT;
  }

  if (!supported.length) {
    return target;
  }
  if (supported.includes(target)) {
    return target;
  }

  // Pick the closest supported effort at or above target (or >= medium)
  const targetIdx = Math.max(minIdx, EFFORT_ORDER.indexOf(target));
  for (let i = targetIdx; i < EFFORT_ORDER.length; i += 1) {
    if (supported.includes(EFFORT_ORDER[i])) return EFFORT_ORDER[i];
  }
  for (let i = targetIdx - 1; i >= minIdx; i -= 1) {
    if (supported.includes(EFFORT_ORDER[i])) return EFFORT_ORDER[i];
  }
  return supported[supported.length - 1] || MIN_SUBAGENT_EFFORT;
}

/**
 * Builds a concise live Codex catalog summary for Superagent routing decisions.
 *
 * @param {Array<object>} available
 * @param {string | null | undefined} [cliDefaultModel]
 * @returns {{ available: Array<object>, latestSol: string | null, latestAstra: string | null, defaultModel: string | null, cliDefaultModel: string | null }}
 */
export function buildCodexCatalogSummary(available = [], cliDefaultModel = null) {
  const list = Array.isArray(available) ? available.filter((m) => m && typeof m.id === 'string') : [];
  const latestSol = findLatestCodexFamily(list, 'sol')?.id ?? null;
  const latestAstra = findLatestCodexFamily(list, 'astra')?.id ?? null;
  const defaultModel = resolveDefaultCodexModel(list, cliDefaultModel);
  return {
    available: list,
    latestSol,
    latestAstra,
    defaultModel,
    cliDefaultModel: typeof cliDefaultModel === 'string' && cliDefaultModel.trim() ? cliDefaultModel.trim() : null,
  };
}
