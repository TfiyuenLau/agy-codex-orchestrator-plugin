import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod/v4';

const ACTIVE_POLL_INTERVAL_MS = 1500;
const AUTH_POLL_INTERVAL_MS = 3000;
const SHIMMER_PERIOD_MS = 1900;

const ToggleAuxPaneResultSchema = z.object({
  isError: z.boolean().optional(),
}).passthrough();

const app = new App(
  { name: 'codex-orchestrator-console', version: '1.3.0' },
  {},
);

// Runtime state (zero localStorage/IndexedDB/cookie usage)
let currentState = null;
let hostCapabilities = {};
let inFlight = false;
let pollTimer = null;
let toastTimer = null;
let toastCopyValue = null;
let pendingAuthUrl = null;
let pendingDeviceCode = null;
let authPollTimer = null;
let pluginDrawerOpen = false;
let quotaPolicyDrawerOpen = false;
const expandedJobIds = new Set();
const collapsedJobIds = new Set();
const copyResetTimers = new WeakMap();

// DOM references
const $ = (id) => document.getElementById(id);
const mk = (tag, cls, text, title) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  if (title) n.title = title;
  return n;
};
const el = {
  statusDot: $('status-dot'),
  statusLabel: $('status-label'),
  driverBadge: $('driver-badge'),
  superagentBadge: $('superagent-badge'),
  btnClearCooldown: $('btn-clear-cooldown'),
  btnRefresh: $('btn-refresh'),

  viewLoading: $('view-loading'),
  viewAuth: $('view-auth'),
  viewMain: $('view-main'),

  btnSignIn: $('btn-sign-in'),
  authDeviceBox: $('auth-device-box'),
  authCodeWrap: $('auth-code-wrap'),
  authDeviceCode: $('auth-device-code'),
  btnCopyCode: $('btn-copy-code'),
  authUrlWrap: $('auth-url-wrap'),
  authUrlText: $('auth-url-text'),
  btnCopyUrl: $('btn-copy-url'),
  btnOpenUrl: $('btn-open-url'),
  authHint: $('auth-hint'),

  selectModel: $('select-model'),
  effortGroup: $('effort-group'),

  quotaSourceBadge: $('quota-source-badge'),
  btnQuotaPolicy: $('btn-quota-policy'),
  quotaPolicyDrawer: $('quota-policy-drawer'),
  inputCodexLow: $('input-codex-low'),
  inputCodexCrit: $('input-codex-crit'),
  selectCodexFallbackModel: $('select-codex-fallback-model'),
  selectCodexFallbackEffort: $('select-codex-fallback-effort'),
  inputAgyLow: $('input-agy-low'),
  selectAgyFallback: $('select-agy-fallback'),
  quotaList: $('quota-list'),

  cacheSession: $('cache-session'),
  cache7d: $('cache-7d'),
  cacheSparkline: $('cache-sparkline'),

  secActive: $('sec-active'),
  activeTitle: $('active-title'),
  activeJobsList: $('active-jobs-list'),
  pendingWorktreesList: $('pending-worktrees-list'),

  threadsList: $('threads-list'),
  recentList: $('recent-list'),

  pluginFooter: $('plugin-footer'),
  pluginDrawer: $('plugin-drawer'),
  pluginDrawerMode: $('plugin-drawer-mode'),
  pluginDrawerRoot: $('plugin-drawer-root'),
  pluginDrawerSourceRow: $('plugin-drawer-source-row'),
  pluginDrawerSource: $('plugin-drawer-source'),
  pluginUpdateNote: $('plugin-update-note'),
  pluginVersionText: $('plugin-version-text'),
  pluginUpdatePill: $('plugin-update-pill'),
  btnPluginManage: $('btn-plugin-manage'),
  btnCopyCmdUpdate: $('btn-copy-cmd-update'),
  btnCopyCmdUninstall: $('btn-copy-cmd-uninstall'),
  btnCopyCmdManage: $('btn-copy-cmd-manage'),

  toast: $('toast'),
  toastMsg: $('toast-msg'),
  toastCopy: $('toast-copy'),
  toastClose: $('toast-close'),
};

function isHiddenFrame() {
  return document.hidden || window.innerWidth === 0 || window.innerHeight === 0;
}

function applyHostContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.dataset.theme = ctx.theme;
  }
  if (ctx.styles && ctx.styles.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

function extractToolPayload(result) {
  if (!result) return null;
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent;
  }
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      if (block && block.type === 'text' && typeof block.text === 'string') {
        try {
          return JSON.parse(block.text);
        } catch {
          // ignore non-JSON text
        }
      }
    }
  }
  return null;
}

function isFullConsoleState(obj) {
  return Boolean(obj && typeof obj === 'object' && obj.auth && obj.driver && obj.models);
}

// Toast helper
function showToast(message, { variant = 'neutral', copyValue = null, durationMs = 4500 } = {}) {
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  toastCopyValue = copyValue;
  el.toastMsg.textContent = message;
  el.toast.className = 'toast' + (variant !== 'neutral' ? ` toast-${variant}` : '');
  el.toastCopy.hidden = !copyValue;
  el.toast.hidden = false;

  if (durationMs > 0) {
    toastTimer = setTimeout(() => {
      el.toast.hidden = true;
      toastTimer = null;
    }, durationMs);
  }
}

function hideToast() {
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  el.toast.hidden = true;
}

async function copyText(text, label = 'Copied', { silent = false } = {}) {
  if (!text) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      if (!silent) showToast(label, { variant: 'success', durationMs: 2200 });
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    if (ok) {
      if (!silent) showToast(label, { variant: 'success', durationMs: 2200 });
      return true;
    }
  } catch {
    // Fall through to toast
  }
  showToast(text, { variant: 'warning', durationMs: 6000 });
  return false;
}

function fileUriToPath(uri) {
  if (!uri || typeof uri !== 'string') return '';
  if (!uri.startsWith('file://')) return uri;
  try {
    const url = new URL(uri);
    let pathname = decodeURIComponent(url.pathname);
    if (/^\/[A-Za-z]:\//.test(pathname)) {
      pathname = pathname.slice(1).replace(/\//g, '\\');
    }
    return pathname;
  } catch {
    return uri.replace(/^file:\/\/\/?/, '');
  }
}

async function openFileInAuxPane(uri) {
  if (!uri) {
    showToast('Report or log file path unavailable', { variant: 'warning' });
    return;
  }
  const readablePath = fileUriToPath(uri);
  try {
    const res = await app.request(
      {
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'fileView', uri },
      },
      ToggleAuxPaneResultSchema,
    );
    if (res && res.isError) {
      showToast(`File view unavailable: ${readablePath}`, {
        variant: 'warning',
        copyValue: readablePath,
        durationMs: 7000,
      });
    }
  } catch (err) {
    const msg = err && typeof err.message === 'string' ? err.message : '';
    const isUnsupported = (err && err.code === -32601) || msg.includes('-32601');
    showToast(
      isUnsupported ? `Open locally: ${readablePath}` : `Could not open file: ${readablePath}`,
      {
        variant: 'warning',
        copyValue: readablePath,
        durationMs: 7000,
      },
    );
  }
}

// Formatting helpers
function formatDurationSec(sec) {
  if (sec == null || Number.isNaN(Number(sec))) return '0s';
  const total = Math.max(0, Math.round(Number(sec)));
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m < 60) return s > 0 ? `${m}m ${s}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  if (h < 24) return `${h}h ${String(rm).padStart(2, '0')}m`;
  const d = Math.floor(h / 24);
  const rh = h % 24;
  return `${d}d ${String(rh).padStart(2, '0')}h`;
}

function formatResetCountdown(resetsInSec) {
  if (resetsInSec == null || Number.isNaN(Number(resetsInSec))) return '';
  const total = Math.max(0, Math.round(Number(resetsInSec)));
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  if (h < 24) return `${h}h ${String(rm).padStart(2, '0')}m`;
  const d = Math.floor(h / 24);
  const rh = h % 24;
  return `${d}d ${String(rh).padStart(2, '0')}h`;
}

function formatRelativeTime(timestampMs) {
  if (!timestampMs) return '--';
  const diffSec = Math.max(0, Math.floor((Date.now() - Number(timestampMs)) / 1000));
  if (diffSec < 45) return 'just now';
  const m = Math.floor(diffSec / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return `${d}d ago`;
}

function formatTokens(count) {
  const n = Number(count) || 0;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function formatHitRate(rate, decimals = 0) {
  if (rate == null || Number.isNaN(Number(rate))) return '--';
  const pct = Math.max(0, Math.min(100, Number(rate) * 100));
  return `${pct.toFixed(decimals)}%`;
}

function createSvgIcon(kind) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  if (kind === 'branch') {
    svg.setAttribute('class', 'icon-14 wt-icon');
    const paths = [
      'M5 3.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Z',
      'M11 5.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Z',
      'M5 10.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Z',
      'M5 6.5v4',
      'M11 8.5c0 2-1.5 3-6 3',
    ];
    for (const d of paths) {
      const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    }
  } else if (kind === 'close') {
    svg.setAttribute('class', 'icon-12');
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', 'M4.5 4.5l7 7M11.5 4.5l-7 7');
    svg.appendChild(p);
  } else if (kind === 'chevron') {
    svg.setAttribute('class', 'icon-12 job-chevron');
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', 'M4.5 6.25 8 9.75l3.5-3.5');
    svg.appendChild(p);
  }
  return svg;
}

// Rendering functions
function renderStatusBar(state) {
  const signedIn = Boolean(state.auth && state.auth.signedIn);
  const driver = state.driver || {};
  const driverStatus = driver.status || 'ready';
  const activeDriver = driver.active || '';

  let dotClass = 'dot-ready';
  let label = 'Ready';
  let showReset = false;

  if (!signedIn) {
    dotClass = 'dot-neutral';
    label = 'Auth Required';
    showReset = false;
  } else if (driverStatus === 'cooldown') {
    dotClass = 'dot-cooldown';
    const remainSec = driver.cooldownUntil
      ? Math.max(0, Math.round((Number(driver.cooldownUntil) - Date.now()) / 1000))
      : 0;
    label = remainSec > 0 ? `Cooldown ${formatResetCountdown(remainSec)}` : 'Cooldown';
    showReset = true;
  } else if (driverStatus === 'error' || driverStatus === 'unavailable') {
    dotClass = 'dot-error';
    label = 'Error';
    showReset = true;
  }

  el.statusDot.className = `dot ${dotClass}`;
  el.statusLabel.textContent = label;
  el.statusLabel.title = driver.lastError || `Driver status: ${label}`;

  if (signedIn && activeDriver) {
    el.driverBadge.textContent = activeDriver;
    el.driverBadge.title = `Active Codex execution driver: ${activeDriver}`;
    el.driverBadge.hidden = false;
  } else {
    el.driverBadge.hidden = true;
  }

  const sa = state.superagent;
  const saLabel = sa && (sa.shortName || sa.displayName);
  if (saLabel) {
    el.superagentBadge.textContent = `Super: ${saLabel}`;
    el.superagentBadge.title = `Superagent: ${sa.displayName || sa.modelId || saLabel}`;
    el.superagentBadge.hidden = false;
  } else {
    el.superagentBadge.hidden = true;
  }

  el.btnClearCooldown.hidden = !showReset;
}

function renderAuthView(state) {
  const auth = state.auth || {};
  const url = auth.pendingUrl || pendingAuthUrl;
  const code = auth.deviceCode || pendingDeviceCode;

  if (url || code) {
    el.authDeviceBox.hidden = false;
    if (code) {
      el.authDeviceCode.textContent = code;
      el.authCodeWrap.hidden = false;
    } else {
      el.authCodeWrap.hidden = true;
    }
    if (url) {
      el.authUrlText.textContent = url;
      el.authUrlText.title = url;
      el.authUrlWrap.hidden = false;
      el.btnOpenUrl.hidden = !Boolean(hostCapabilities && hostCapabilities.openLinks);
    } else {
      el.authUrlWrap.hidden = true;
    }
    el.authHint.textContent = code
      ? 'Open the URL and enter the device code, then refresh.'
      : 'Complete sign-in in your browser; this panel refreshes automatically.';
    el.authHint.hidden = false;
  } else {
    el.authDeviceBox.hidden = true;
  }
}

const DEFAULT_EFFORT_TIERS = [
  { id: 'low', label: 'Low', description: 'Low: Fast responses with minimal reasoning' },
  { id: 'medium', label: 'Med', description: 'Med: Balanced speed and reasoning depth' },
  { id: 'high', label: 'High', description: 'High: Deeper reasoning for complex tasks' },
];

const DEFAULT_EFFORT_DESCRIPTIONS = {
  auto: "Auto: Let the selected model use its default reasoning effort",
  low: 'Low: Fast responses with minimal reasoning',
  medium: 'Med: Balanced speed and reasoning depth',
  high: 'High: Deeper reasoning for complex tasks',
  xhigh: 'XHigh: Extra-high reasoning for hard debugging and architecture',
  max: 'Max: Maximum reasoning depth for complex problems',
  ultra: 'Ultra: Highest available reasoning tier',
};

function formatEffortLabel(id, explicitLabel) {
  if (explicitLabel && typeof explicitLabel === 'string') return explicitLabel;
  const key = String(id || '').toLowerCase();
  switch (key) {
    case 'auto': return 'Auto';
    case 'low': return 'Low';
    case 'medium': return 'Med';
    case 'high': return 'High';
    case 'xhigh': return 'XHigh';
    case 'max': return 'Max';
    case 'ultra': return 'Ultra';
    default: return key ? key.charAt(0).toUpperCase() + key.slice(1) : '';
  }
}

function normalizeModels(models) {
  const rawList = Array.isArray(models && models.available) ? models.available : [];
  const selected = (models && models.selected) || '';
  const normalized = [];
  const seen = new Set();

  for (const item of rawList) {
    if (typeof item === 'string' && item) {
      if (!seen.has(item)) {
        seen.add(item);
        normalized.push({ id: item, label: item, defaultReasoningEffort: null, supportedEfforts: null });
      }
    } else if (item && typeof item === 'object' && item.id) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        normalized.push({
          id: item.id,
          label: item.label || item.id,
          defaultReasoningEffort: item.defaultReasoningEffort || null,
          supportedEfforts: Array.isArray(item.supportedEfforts) ? item.supportedEfforts : null,
        });
      }
    }
  }

  if (selected && !seen.has(selected)) {
    normalized.unshift({ id: selected, label: selected, defaultReasoningEffort: null, supportedEfforts: null });
  }
  if (normalized.length === 0) {
    normalized.push({ id: '', label: 'Default (CLI config)', defaultReasoningEffort: null, supportedEfforts: null });
  }
  return normalized;
}

function resolveSupportedEfforts(models, selectedModelId, normalizedModels) {
  const selectedObj = normalizedModels.find((m) => m.id === selectedModelId) || null;
  const rawEfforts =
    (selectedObj && Array.isArray(selectedObj.supportedEfforts) && selectedObj.supportedEfforts.length > 0
      ? selectedObj.supportedEfforts
      : null) ||
    (models && Array.isArray(models.supportedEfforts) && models.supportedEfforts.length > 0
      ? models.supportedEfforts
      : null) ||
    DEFAULT_EFFORT_TIERS;

  const defaultEffortNote = selectedObj && selectedObj.defaultReasoningEffort
    ? ` (model default: ${formatEffortLabel(selectedObj.defaultReasoningEffort)})`
    : '';

  let autoEntry = {
    id: 'auto',
    label: 'Auto',
    description: `${DEFAULT_EFFORT_DESCRIPTIONS.auto}${defaultEffortNote}`,
  };
  const rest = [];
  const seen = new Set(['auto']);

  for (const item of rawEfforts) {
    const rawId = typeof item === 'string' ? item : item && item.id;
    if (!rawId || typeof rawId !== 'string') continue;
    const id = rawId.toLowerCase();
    const explicitLabel = typeof item === 'object' ? item.label : null;
    const explicitDesc = typeof item === 'object' ? item.description : null;
    const label = formatEffortLabel(id, explicitLabel);
    const description = explicitDesc || DEFAULT_EFFORT_DESCRIPTIONS[id] || `${label} reasoning effort`;

    if (id === 'auto') {
      autoEntry = {
        id: 'auto',
        label,
        description: explicitDesc ? `${explicitDesc}${defaultEffortNote}` : autoEntry.description,
      };
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    rest.push({ id, label, description });
  }

  return [autoEntry, ...rest];
}

function renderEffortControl(models, selectedModelId, normalizedModels = null) {
  const modelList = normalizedModels || normalizeModels(models);
  const efforts = resolveSupportedEfforts(models, selectedModelId, modelList);
  const activeEffort = String((models && models.effort) || 'auto').toLowerCase();

  const nextSig = efforts.map((e) => `${e.id}=${e.label}=${e.description}`).join('|');
  if (el.effortGroup.dataset.sig !== nextSig) {
    el.effortGroup.textContent = '';
    for (const effort of efforts) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'seg-btn';
      btn.setAttribute('role', 'radio');
      btn.setAttribute('aria-checked', 'false');
      btn.dataset.effort = effort.id;
      btn.textContent = effort.label;
      btn.title = effort.description;
      el.effortGroup.appendChild(btn);
    }
    el.effortGroup.dataset.sig = nextSig;
  }

  const buttons = el.effortGroup.querySelectorAll('.seg-btn');
  for (const btn of buttons) {
    const isSelected = btn.dataset.effort === activeEffort;
    btn.classList.toggle('active', isSelected);
    btn.setAttribute('aria-checked', String(isSelected));
  }
}

function renderModelAndEffort(state) {
  const models = state.models || {};
  const normalized = normalizeModels(models).filter((m) => m.id);
  const defaultModelId = models.defaultModel || '';
  const defaultObj = defaultModelId ? normalized.find((m) => m.id === defaultModelId) : null;
  const defaultLabel = defaultObj ? defaultObj.label : defaultModelId;
  const autoOption = {
    id: '',
    label: defaultLabel ? `Auto (${defaultLabel})` : 'Auto (Codex Default)',
  };
  const options = [autoOption, ...normalized];
  const pinned = models.pinned || '';
  const effectiveModelId =
    models.pinned || models.defaultModel || models.selected || (normalized[0] && normalized[0].id) || '';

  // Only rebuild select options if changed to avoid disrupting open native menus
  const nextSignature = options.map((m) => `${m.id}=${m.label}`).join('|');
  if (el.selectModel.dataset.sig !== nextSignature) {
    el.selectModel.textContent = '';
    for (const m of options) {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.label;
      el.selectModel.appendChild(opt);
    }
    el.selectModel.dataset.sig = nextSignature;
  }
  el.selectModel.value = pinned;

  renderEffortControl(models, effectiveModelId, normalized);
}

const DEFAULT_QUOTA_POLICY = {
  codexLowQuotaPct: 30,
  codexCriticalQuotaPct: 15,
  codexFallbackModel: null,
  codexFallbackEffort: 'high',
  agyLowQuotaPct: 30,
  agyFallbackSubagentModel: 'flash',
};

function clampInt(val, min, max, fallback) {
  if (val === '' || val == null) return fallback;
  const n = Math.round(Number(val));
  if (Number.isNaN(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function normalizeQuotaPolicy(raw) {
  const p = raw && typeof raw === 'object' ? raw : {};
  const agyModel = ['flash', 'flash_lite', 'pro', 'inherit'].includes(p.agyFallbackSubagentModel)
    ? p.agyFallbackSubagentModel
    : DEFAULT_QUOTA_POLICY.agyFallbackSubagentModel;
  return {
    codexLowQuotaPct: clampInt(p.codexLowQuotaPct, 1, 80, DEFAULT_QUOTA_POLICY.codexLowQuotaPct),
    codexCriticalQuotaPct: clampInt(p.codexCriticalQuotaPct, 1, 50, DEFAULT_QUOTA_POLICY.codexCriticalQuotaPct),
    codexFallbackModel: typeof p.codexFallbackModel === 'string' && p.codexFallbackModel ? p.codexFallbackModel : null,
    codexFallbackEffort: typeof p.codexFallbackEffort === 'string' && p.codexFallbackEffort
      ? p.codexFallbackEffort.toLowerCase()
      : DEFAULT_QUOTA_POLICY.codexFallbackEffort,
    agyLowQuotaPct: clampInt(p.agyLowQuotaPct, 1, 80, DEFAULT_QUOTA_POLICY.agyLowQuotaPct),
    agyFallbackSubagentModel: agyModel,
  };
}

function setQuotaPolicyDrawerOpen(nextOpen) {
  quotaPolicyDrawerOpen = Boolean(nextOpen);
  el.quotaPolicyDrawer.hidden = !quotaPolicyDrawerOpen;
  el.btnQuotaPolicy.setAttribute('aria-expanded', String(quotaPolicyDrawerOpen));
}

function syncSelectOptions(selectEl, options, desiredValue) {
  const sig = options.map((o) => `${o.value}=${o.label}`).join('|');
  if (selectEl.dataset.sig !== sig) {
    selectEl.textContent = '';
    for (const o of options) {
      const opt = document.createElement('option');
      opt.value = o.value;
      opt.textContent = o.label;
      selectEl.appendChild(opt);
    }
    selectEl.dataset.sig = sig;
  }
  if (document.activeElement !== selectEl) {
    selectEl.value = desiredValue;
  }
}

function getFallbackEffortChoices(models, targetModelId, normalizedModels = null) {
  const list = normalizedModels || normalizeModels(models).filter((m) => m.id);
  const efforts = resolveSupportedEfforts(models, targetModelId, list).filter((e) => e.id !== 'auto');
  return efforts.length > 0 ? efforts : DEFAULT_EFFORT_TIERS;
}

function resolveFallbackEffortForModel(models, targetModelId, candidateEffort) {
  const choices = getFallbackEffortChoices(models, targetModelId);
  if (choices.some((e) => e.id === candidateEffort)) {
    return candidateEffort;
  }
  if (choices.some((e) => e.id === DEFAULT_QUOTA_POLICY.codexFallbackEffort)) {
    return DEFAULT_QUOTA_POLICY.codexFallbackEffort;
  }
  return choices[0].id;
}

function renderQuotaPolicy(state) {
  const policy = normalizeQuotaPolicy(state.quota && state.quota.policy);
  const models = state.models || {};
  const normalizedAvailable = normalizeModels(models).filter((m) => m.id);

  const modelOptions = [{ value: '', label: 'Keep current' }];
  const seenModels = new Set(['']);
  for (const m of normalizedAvailable) {
    if (!seenModels.has(m.id)) {
      seenModels.add(m.id);
      modelOptions.push({ value: m.id, label: m.label });
    }
  }
  if (policy.codexFallbackModel && !seenModels.has(policy.codexFallbackModel)) {
    modelOptions.push({ value: policy.codexFallbackModel, label: policy.codexFallbackModel });
  }
  syncSelectOptions(el.selectCodexFallbackModel, modelOptions, policy.codexFallbackModel || '');

  const effortTargetModel =
    policy.codexFallbackModel || models.pinned || models.defaultModel || models.selected || '';
  const effortChoices = getFallbackEffortChoices(models, effortTargetModel, normalizedAvailable);
  const effortOptions = effortChoices.map((e) => ({
    value: e.id,
    label: e.label,
  }));
  if (policy.codexFallbackEffort && !effortOptions.some((e) => e.value === policy.codexFallbackEffort)) {
    effortOptions.push({
      value: policy.codexFallbackEffort,
      label: formatEffortLabel(policy.codexFallbackEffort),
    });
  }
  syncSelectOptions(el.selectCodexFallbackEffort, effortOptions, policy.codexFallbackEffort);
  el.selectCodexFallbackEffort.title = effortTargetModel
    ? `Reasoning effort for Codex fallback (${effortTargetModel})`
    : 'Reasoning effort for Codex fallback model';

  if (document.activeElement !== el.inputCodexLow) {
    el.inputCodexLow.value = String(policy.codexLowQuotaPct);
  }
  if (document.activeElement !== el.inputCodexCrit) {
    el.inputCodexCrit.value = String(policy.codexCriticalQuotaPct);
  }
  if (document.activeElement !== el.inputAgyLow) {
    el.inputAgyLow.value = String(policy.agyLowQuotaPct);
  }
  if (document.activeElement !== el.selectAgyFallback) {
    el.selectAgyFallback.value = policy.agyFallbackSubagentModel;
  }
}

function isFiniteNumber(val) {
  return val !== '' && val != null && Number.isFinite(Number(val));
}

function createQuotaBarRow({ label, remainingPct, resetsInSec, lowPct, critPct, titleText, extraClass = '' }) {
  const clampedRemaining = Math.max(0, Math.min(100, Math.round(Number(remainingPct))));
  const row = document.createElement('div');
  row.className = extraClass ? `quota-row ${extraClass}` : 'quota-row';

  const nameEl = document.createElement('span');
  nameEl.className = 'quota-name';
  nameEl.textContent = label;
  row.appendChild(nameEl);

  const track = document.createElement('div');
  track.className = 'quota-bar-track';
  track.setAttribute('role', 'progressbar');
  track.setAttribute('aria-label', `${label} quota remaining`);
  track.setAttribute('aria-valuemin', '0');
  track.setAttribute('aria-valuemax', '100');
  track.setAttribute('aria-valuenow', String(clampedRemaining));

  const resetStr = formatResetCountdown(resetsInSec);
  track.setAttribute(
    'aria-valuetext',
    resetStr ? `${clampedRemaining}% left, resets in ${resetStr}` : `${clampedRemaining}% left`,
  );

  const fill = document.createElement('div');
  let levelClass = 'level-info';
  if (clampedRemaining <= critPct) levelClass = 'level-danger';
  else if (clampedRemaining <= lowPct) levelClass = 'level-warning';
  fill.className = `quota-bar-fill ${levelClass}`;
  fill.style.width = `${clampedRemaining}%`;
  track.appendChild(fill);
  row.appendChild(track);

  const meta = document.createElement('span');
  meta.className = 'quota-meta tabular';
  meta.textContent = resetStr ? `${clampedRemaining}% left · ${resetStr}` : `${clampedRemaining}% left`;
  row.appendChild(meta);

  row.title = titleText;
  return row;
}

function renderQuota(state) {
  const quota = state.quota || { source: 'local' };
  const policy = normalizeQuotaPolicy(quota.policy);
  const isLocal = quota.source !== 'official';
  el.quotaSourceBadge.hidden = !isLocal;

  const agy = quota.agy && typeof quota.agy === 'object' ? quota.agy : null;
  const agyGemini = agy && agy.gemini && typeof agy.gemini === 'object' ? agy.gemini : null;
  const hasAgy = Boolean(
    agyGemini && (isFiniteNumber(agyGemini.fiveHourRemainingPct) || isFiniteNumber(agyGemini.weeklyRemainingPct)),
  );

  const codexWindows = [
    { label: hasAgy ? 'Codex 5h' : '5h', fullLabel: 'Codex 5h', data: quota.fiveHour || {} },
    { label: hasAgy ? 'Codex 7d' : 'Weekly', fullLabel: 'Codex Weekly', data: quota.weekly || {} },
  ];

  el.quotaList.textContent = '';
  for (const win of codexWindows) {
    const hasRemaining = isFiniteNumber(win.data.remainingPercent);
    const hasUsed = isFiniteNumber(win.data.usedPercent);
    const hasOfficialPct = !isLocal && (hasRemaining || hasUsed);

    if (hasOfficialPct) {
      const remainingPct = hasRemaining
        ? Math.max(0, Math.min(100, Math.round(Number(win.data.remainingPercent))))
        : Math.max(0, Math.min(100, 100 - Math.round(Number(win.data.usedPercent))));
      const usedPct = hasUsed
        ? Math.max(0, Math.min(100, Math.round(Number(win.data.usedPercent))))
        : Math.max(0, Math.min(100, 100 - remainingPct));
      const resetStr = formatResetCountdown(win.data.resetsInSec);
      const resetDetail = resetStr ? `, resets in ${resetStr}` : '';
      el.quotaList.appendChild(
        createQuotaBarRow({
          label: win.label,
          remainingPct,
          resetsInSec: win.data.resetsInSec,
          lowPct: policy.codexLowQuotaPct,
          critPct: policy.codexCriticalQuotaPct,
          titleText: `${win.fullLabel} quota: ${remainingPct}% remaining (${usedPct}% used)${resetDetail}`,
        }),
      );
    } else {
      const row = document.createElement('div');
      row.className = 'quota-row local-mode';

      const nameEl = document.createElement('span');
      nameEl.className = 'quota-name';
      nameEl.textContent = win.label;
      row.appendChild(nameEl);

      const meta = document.createElement('span');
      meta.className = 'quota-meta tabular';
      const calls = Number(win.data.calls) || 0;
      const tokens = Number(win.data.tokens) || 0;
      meta.textContent = `${calls} calls · ${formatTokens(tokens)} tok`;
      row.appendChild(meta);
      row.title = `${win.fullLabel} local usage: ${calls} calls, ${formatTokens(tokens)} tokens (official quota telemetry unavailable)`;
      el.quotaList.appendChild(row);
    }
  }

  if (hasAgy) {
    const claudeGpt = agy.claudeGpt && typeof agy.claudeGpt === 'object' ? agy.claudeGpt : null;
    const claudeParts = [];
    if (claudeGpt && isFiniteNumber(claudeGpt.fiveHourRemainingPct)) {
      claudeParts.push(`5h ${Math.max(0, Math.min(100, Math.round(Number(claudeGpt.fiveHourRemainingPct))))}%`);
    }
    if (claudeGpt && isFiniteNumber(claudeGpt.weeklyRemainingPct)) {
      claudeParts.push(`7d ${Math.max(0, Math.min(100, Math.round(Number(claudeGpt.weeklyRemainingPct))))}%`);
    }
    const claudeDetail = claudeParts.length > 0 ? ` · Claude/GPT: ${claudeParts.join(', ')} remaining` : '';
    const agyCritPct = Math.floor(policy.agyLowQuotaPct / 2);

    const agyWindows = [
      {
        label: 'AGY 5h',
        fullLabel: 'AGY Gemini 5h',
        remainingPct: agyGemini.fiveHourRemainingPct,
        resetsInSec: agyGemini.fiveHourResetsInSec,
      },
      {
        label: 'AGY 7d',
        fullLabel: 'AGY Gemini Weekly',
        remainingPct: agyGemini.weeklyRemainingPct,
        resetsInSec: agyGemini.weeklyResetsInSec,
      },
    ];

    let isFirstAgy = true;
    for (const win of agyWindows) {
      if (!isFiniteNumber(win.remainingPct)) continue;
      const clamped = Math.max(0, Math.min(100, Math.round(Number(win.remainingPct))));
      const resetStr = formatResetCountdown(win.resetsInSec);
      const resetDetail = resetStr ? `, resets in ${resetStr}` : '';
      el.quotaList.appendChild(
        createQuotaBarRow({
          label: win.label,
          remainingPct: clamped,
          resetsInSec: win.resetsInSec,
          lowPct: policy.agyLowQuotaPct,
          critPct: agyCritPct,
          titleText: `${win.fullLabel} quota: ${clamped}% remaining${resetDetail}${claudeDetail}`,
          extraClass: isFirstAgy ? 'quota-group-start' : '',
        }),
      );
      isFirstAgy = false;
    }
  }

  renderQuotaPolicy(state);
}

function renderCache(state) {
  const cache = state.cache || {};
  el.cacheSession.textContent = formatHitRate(cache.sessionHitRate, 1);
  el.cache7d.textContent = formatHitRate(cache.sevenDayHitRate, 1);

  const rawPoints = Array.isArray(cache.dailySparkline) ? cache.dailySparkline : [];
  const points = rawPoints.length >= 7
    ? rawPoints.slice(-7)
    : [...new Array(7 - rawPoints.length).fill(0), ...rawPoints];

  el.cacheSparkline.textContent = '';
  points.forEach((val, idx) => {
    const rate = Math.max(0, Math.min(1, Number(val) || 0));
    const bar = document.createElement('div');
    bar.className = 'spark-bar' + (idx === points.length - 1 ? ' latest' : '');
    const heightPx = rate > 0 ? Math.max(3, Math.round(rate * 16)) : 2;
    bar.style.height = `${heightPx}px`;
    bar.title = `Day ${idx + 1}: ${Math.round(rate * 100)}%`;
    el.cacheSparkline.appendChild(bar);
  });
}

function createActionButton(text, title, ariaLabel, onClick) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn-ghost btn-xs';
  btn.textContent = text;
  btn.title = title;
  btn.setAttribute('aria-label', ariaLabel);
  btn.addEventListener('click', () => onClick(btn));
  return btn;
}

function appendFileActionButtons(container, item, scopeLabel) {
  const specs = [
    [item.reportUri, 'Report', 'Open readable Markdown run report'],
    [item.diffUri, 'Diff', 'Open git diff patch for changes'],
    [item.logUri, 'Log', 'Open raw worker execution log'],
  ];
  for (const [uri, label, tip] of specs) {
    if (uri) {
      container.appendChild(createActionButton(label, tip, `${label} for ${scopeLabel}`, () => openFileInAuxPane(uri)));
    }
  }
}

function formatShortModelTag(model, effort) {
  const m = typeof model === 'string' && model
    ? model.replace(/^gpt-\d+(?:\.\d+)?[-\s]+/i, '').toLowerCase()
    : '';
  const e = typeof effort === 'string' && effort ? effort.toLowerCase() : '';
  if (!m && !e) return null;
  return {
    text: m && e ? `${m} · ${e}` : m || e,
    title: m && e ? `${model} (${effort})` : model || `Effort: ${effort}`,
  };
}

function shortenAgyResolvedModel(resolvedModel) {
  if (typeof resolvedModel !== 'string' || !resolvedModel.trim()) return '';
  return resolvedModel
    .trim()
    .replace(/^gemini-\d+(?:\.\d+)*-/i, '')
    .replace(/(?:-(?:tiered|high|low))+$/i, '');
}

function formatJobModelTag(item) {
  if (item && item.family === 'agy') {
    const tier = typeof item.requestedModel === 'string' && item.requestedModel.trim()
      ? item.requestedModel.trim().toLowerCase()
      : (typeof item.model === 'string' && item.model.trim() ? item.model.trim().toLowerCase() : '');
    const resolved = typeof item.resolvedModel === 'string' && item.resolvedModel.trim()
      ? item.resolvedModel.trim()
      : '';
    const shortResolved = shortenAgyResolvedModel(resolved);
    if (!tier && !shortResolved) return null;
    const text = tier && shortResolved
      ? (tier === shortResolved.toLowerCase() ? tier : `${tier} · ${shortResolved}`)
      : (tier || shortResolved);
    const title = tier && resolved
      ? `AGY ${tier} (${resolved})`
      : (tier ? `AGY ${tier}` : `AGY (${resolved})`);
    return { text, title };
  }
  return formatShortModelTag(item && item.model, item && item.effort);
}

function createFamilyBadge(family, mini = false) {
  const isAgy = family === 'agy';
  const cls = `job-tag ${mini ? 'job-tag-mini ' : ''}${isAgy ? 'job-tag-agy' : 'job-tag-codex'}`;
  return mk('span', cls, isAgy ? 'AGY' : 'CODEX', isAgy ? 'AGY native subagent' : 'Codex CLI worker');
}

function renderActive(state) {
  const activeJobs = Array.isArray(state.activeJobs) ? state.activeJobs : [];
  const pendingWorktrees = Array.isArray(state.pendingWorktrees) ? state.pendingWorktrees : [];
  const totalCount = activeJobs.length + pendingWorktrees.length;

  const activeIds = new Set(activeJobs.map((j) => j.jobId || j.scopeKey || '').filter(Boolean));
  for (const id of expandedJobIds) if (!activeIds.has(id)) expandedJobIds.delete(id);
  for (const id of collapsedJobIds) if (!activeIds.has(id)) collapsedJobIds.delete(id);

  if (totalCount === 0) {
    el.secActive.hidden = true;
    el.activeJobsList.textContent = '';
    el.pendingWorktreesList.textContent = '';
    return;
  }

  el.secActive.hidden = false;
  el.activeTitle.textContent = `ACTIVE (${totalCount})`;
  el.activeJobsList.textContent = '';

  const shimmerDelayMs = -(Date.now() % SHIMMER_PERIOD_MS);
  const firstRunning = activeJobs.find((j) => j.status === 'running');
  const firstRunningKey = firstRunning ? (firstRunning.jobId || firstRunning.scopeKey || '') : '';
  const timelinesToScroll = [];

  for (const job of activeJobs) {
    const family = job.family === 'agy' ? 'agy' : 'codex';
    const isRunning = job.status === 'running';
    const jobKey = job.jobId || job.scopeKey || '';
    const jobScopeLabel = job.scopeKey || job.jobId || 'worker';
    const isExpanded = Boolean(
      jobKey && (expandedJobIds.has(jobKey) || (jobKey === firstRunningKey && !collapsedJobIds.has(jobKey))),
    );

    const item = mk('div', 'job-item' + (isRunning ? ' running' : ''));
    const top = mk('div', 'job-top');
    const head = mk('div', 'job-head');

    const statusIcon = mk('span', isRunning ? 'spinner' : `dot ${statusToDotClass(job.status)}`);
    statusIcon.setAttribute('aria-hidden', 'true');
    head.appendChild(statusIcon);

    head.appendChild(createFamilyBadge(family, false));
    head.appendChild(mk('span', 'job-scope', jobScopeLabel, jobKey || jobScopeLabel));
    const phasePart = job.phase ? `${job.phase} · ` : '';
    head.appendChild(mk('span', 'job-meta tabular', `${phasePart}${formatDurationSec(job.elapsedSec)}`));

    const modelTag = formatJobModelTag({ ...job, family });
    if (modelTag) {
      head.appendChild(mk('span', 'job-tag job-tag-model', modelTag.text, modelTag.title));
    }
    if (job.fallbackApplied === true) {
      head.appendChild(
        mk('span', 'job-tag job-tag-fallback', 'FALLBACK', job.fallbackReason || 'Downgraded by quota policy'),
      );
    }
    if (job.worktreePath) {
      head.appendChild(mk('span', 'job-tag', 'isolated', `Isolated worktree: ${job.worktreePath}`));
    }
    top.appendChild(head);

    const actions = mk('div', 'job-actions');
    if (isRunning) {
      if (job.reportUri) {
        actions.appendChild(
          createActionButton('Report', 'Open readable Markdown run report', `Report for ${jobScopeLabel}`, () =>
            openFileInAuxPane(job.reportUri),
          ),
        );
      }
      if (job.logUri) {
        actions.appendChild(
          createActionButton('Log', 'Open worker log', `Log for ${jobScopeLabel}`, () => openFileInAuxPane(job.logUri)),
        );
      }
      if (family !== 'agy') {
        actions.appendChild(
          createActionButton('Cancel', 'Cancel running worker', `Cancel ${jobScopeLabel}`, (btn) =>
            runControlAction('cancel_job', { jobId: job.jobId }, btn),
          ),
        );
      }
    } else {
      appendFileActionButtons(actions, job, jobScopeLabel);
    }

    const toggleBtn = mk('button', 'btn-ghost btn-xs job-toggle-btn', null, isExpanded ? 'Hide monitor' : 'Show monitor');
    toggleBtn.type = 'button';
    toggleBtn.setAttribute('aria-expanded', String(isExpanded));
    toggleBtn.setAttribute('aria-label', `${isExpanded ? 'Hide' : 'Show'} details for ${jobScopeLabel}`);
    toggleBtn.append(mk('span', null, isExpanded ? 'Hide' : 'Details'), createSvgIcon('chevron'));
    toggleBtn.addEventListener('click', () => {
      if (!jobKey) return;
      if (isExpanded) {
        expandedJobIds.delete(jobKey);
        collapsedJobIds.add(jobKey);
      } else {
        collapsedJobIds.delete(jobKey);
        expandedJobIds.add(jobKey);
      }
      if (currentState) renderActive(currentState);
    });
    actions.appendChild(toggleBtn);
    top.appendChild(actions);
    item.appendChild(top);

    if (job.objective) {
      item.appendChild(mk('div', 'job-objective', job.objective, job.objective));
    }

    if (job.liveActivity) {
      const activity = mk(
        'div',
        'job-activity' + (isRunning ? ' animate-shimmer-text' : ''),
        job.liveActivity,
        job.liveActivity,
      );
      if (isRunning) activity.style.animationDelay = `${shimmerDelayMs}ms`;
      item.appendChild(activity);
    }

    if (isExpanded) {
      const detail = mk('div', 'job-detail');
      const targetFiles = Array.isArray(job.targetFiles) ? job.targetFiles.filter(Boolean) : [];
      const reasoningLines = Array.isArray(job.reasoningLines) ? job.reasoningLines.filter(Boolean) : [];
      const timeline = Array.isArray(job.timeline) ? job.timeline.filter(Boolean) : [];
      const preview = typeof job.messagePreview === 'string' ? job.messagePreview.trim() : '';
      const usage = job.liveUsage && typeof job.liveUsage === 'object' ? job.liveUsage : null;
      const inTok = usage ? Number(usage.inputTokens) || 0 : 0;
      const cachedTok = usage ? Number(usage.cachedInputTokens) || 0 : 0;
      const outTok = usage ? Number(usage.outputTokens) || 0 : 0;
      const hasUsage = inTok > 0 || outTok > 0;

      if (hasUsage || targetFiles.length > 0) {
        const metaRow = mk('div', 'job-detail-meta tabular');
        if (hasUsage) {
          const cachePct = inTok > 0 ? Math.round(Math.min(100, Math.max(0, (cachedTok / inTok) * 100))) : 0;
          metaRow.appendChild(
            mk(
              'span',
              null,
              `In ${formatTokens(inTok)} · ${cachePct}% cache · Out ${formatTokens(outTok)}`,
              `In: ${inTok.toLocaleString()} (${cachedTok.toLocaleString()} cached), Out: ${outTok.toLocaleString()}`,
            ),
          );
        }
        if (targetFiles.length > 0) {
          const n = targetFiles.length;
          metaRow.appendChild(mk('span', null, `${n} target ${n === 1 ? 'file' : 'files'}`, targetFiles.join('\n')));
        }
        detail.appendChild(metaRow);
      }

      if (reasoningLines.length > 0) {
        const rWrap = mk('div', 'job-reasoning');
        rWrap.appendChild(mk('div', 'job-detail-label', 'THINKING'));
        const list = mk('ul', 'job-reasoning-list');
        for (const line of reasoningLines) list.appendChild(mk('li', null, line, line));
        rWrap.appendChild(list);
        detail.appendChild(rWrap);
      }

      if (timeline.length > 0) {
        const tWrap = mk('div', 'job-detail-block');
        tWrap.appendChild(mk('div', 'job-detail-label', `STEPS (${timeline.length})`));
        const tl = mk('div', 'job-timeline');
        for (const step of timeline) tl.appendChild(mk('div', 'job-step', step, step));
        tWrap.appendChild(tl);
        detail.appendChild(tWrap);
        timelinesToScroll.push(tl);
      }

      if (preview) {
        const pWrap = mk('div', 'job-preview');
        pWrap.appendChild(mk('div', 'job-detail-label', 'OUTPUT'));
        pWrap.appendChild(mk('div', 'job-preview-text', preview));
        detail.appendChild(pWrap);
      }

      if (!hasUsage && targetFiles.length === 0 && reasoningLines.length === 0 && timeline.length === 0 && !preview) {
        detail.appendChild(
          mk('div', 'job-detail-empty', isRunning ? 'Waiting for live worker events...' : 'No detailed worker events recorded.'),
        );
      }
      item.appendChild(detail);
    }

    el.activeJobsList.appendChild(item);
  }

  for (const tl of timelinesToScroll) tl.scrollTop = tl.scrollHeight;

  // Render pending worktrees
  el.pendingWorktreesList.textContent = '';
  for (const wt of pendingWorktrees) {
    const row = document.createElement('div');
    row.className = 'wt-row';

    const info = document.createElement('div');
    info.className = 'wt-info';
    info.appendChild(createSvgIcon('branch'));

    const name = document.createElement('span');
    name.className = 'job-scope';
    name.textContent = wt.scopeKey || wt.jobId || 'worktree';
    name.title = wt.worktreePath || wt.scopeKey || '';
    info.appendChild(name);

    const diffStat = document.createElement('span');
    diffStat.className = 'wt-diffstat tabular';
    if (wt.insertions != null || wt.deletions != null) {
      const ins = document.createElement('span');
      ins.className = 'diff-ins';
      ins.textContent = `+${Number(wt.insertions) || 0}`;
      const sep = document.createTextNode(' ');
      const del = document.createElement('span');
      del.className = 'diff-del';
      del.textContent = `-${Number(wt.deletions) || 0}`;
      diffStat.append(ins, sep, del);
    } else if (wt.filesChanged != null) {
      diffStat.textContent = `${wt.filesChanged} files`;
    }
    info.appendChild(diffStat);
    row.appendChild(info);

    const actions = document.createElement('div');
    actions.className = 'job-actions';
    const wtScopeLabel = wt.scopeKey || wt.jobId || 'worktree';

    appendFileActionButtons(actions, wt, wtScopeLabel);

    const btnDiscard = document.createElement('button');
    btnDiscard.type = 'button';
    btnDiscard.className = 'btn-icon btn-icon-xs';
    btnDiscard.title = 'Discard this isolated worktree and delete its uncommitted changes';
    btnDiscard.setAttribute('aria-label', `Discard worktree ${wtScopeLabel}`);
    btnDiscard.appendChild(createSvgIcon('close'));
    btnDiscard.addEventListener('click', () =>
      runControlAction('discard_worktree', { jobId: wt.jobId, worktreePath: wt.worktreePath }, btnDiscard),
    );
    actions.appendChild(btnDiscard);

    row.appendChild(actions);
    el.pendingWorktreesList.appendChild(row);
  }
}

function renderThreads(state) {
  const threads = Array.isArray(state.threads) ? state.threads : [];
  el.threadsList.textContent = '';

  if (threads.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-line';
    empty.textContent = 'No active threads';
    el.threadsList.appendChild(empty);
    return;
  }

  for (const th of threads) {
    const scopeLabel = th.scopeKey || 'default';
    const resetScopeKey = th.key || th.scopeKey;
    const convId = typeof th.conversationId === 'string' && th.conversationId ? th.conversationId : null;
    const modelHint = typeof th.model === 'string' && th.model ? th.model : null;
    const turnCount = Number(th.turns) || 0;
    const maxTurns = Number(th.maxTurns) || 6;
    const hitRateStr = formatHitRate(th.hitRate, 0);

    const row = document.createElement('div');
    row.className = 'thread-row';

    const name = document.createElement('span');
    name.className = 'row-name';
    name.textContent = scopeLabel;
    const tooltipParts = [`Thread scope: ${scopeLabel}`];
    if (convId) tooltipParts.push(`Conversation: ${convId}`);
    if (modelHint) tooltipParts.push(`Model: ${modelHint}`);
    name.title = tooltipParts.join(' · ');
    row.appendChild(name);

    const turns = document.createElement('span');
    turns.className = 'row-stat tabular';
    turns.textContent = `${turnCount}/${maxTurns}`;
    turns.title = `Conversation turns used (${turnCount} of ${maxTurns} max before rollover)`;
    row.appendChild(turns);

    const hit = document.createElement('span');
    hit.className = 'row-stat tabular';
    hit.textContent = hitRateStr;
    hit.title = `Prompt cache hit rate for ${scopeLabel}: ${hitRateStr}`;
    row.appendChild(hit);

    const btnReset = document.createElement('button');
    btnReset.type = 'button';
    btnReset.className = 'btn-ghost btn-xs';
    btnReset.textContent = 'Reset';
    const convDetail = convId ? ` (conversation ${convId})` : '';
    btnReset.title = `Reset conversation thread for ${scopeLabel}${convDetail} (clears Codex thread history)`;
    btnReset.setAttribute('aria-label', `Reset thread ${scopeLabel}`);
    btnReset.addEventListener('click', () =>
      runControlAction('reset_thread', { scopeKey: resetScopeKey }, btnReset),
    );
    row.appendChild(btnReset);

    el.threadsList.appendChild(row);
  }
}

function statusToDotClass(status) {
  switch (String(status || '').toLowerCase()) {
    case 'completed':
    case 'succeeded':
    case 'ready':
      return 'dot-success';
    case 'failed':
    case 'error':
    case 'no_op_refusal':
      return 'dot-danger';
    case 'blocked':
    case 'cancelled':
    case 'canceled':
    case 'escalated':
    case 'cooldown':
      return 'dot-warning';
    case 'running':
      return 'dot-info';
    default:
      return 'dot-neutral';
  }
}

function renderRecent(state) {
  const runs = Array.isArray(state.recentRuns) ? state.recentRuns.slice(0, 8) : [];
  el.recentList.textContent = '';

  if (runs.length === 0) {
    const empty = mk('div', 'empty-line', 'No recent runs');
    el.recentList.appendChild(empty);
    return;
  }

  for (const run of runs) {
    const family = run.family === 'agy' ? 'agy' : 'codex';
    const runLabel = run.scopeKey || run.jobId || 'run';
    const statusLabel = run.status || 'completed';
    const targetUri = run.reportUri || run.logUri || null;
    const isReport = Boolean(run.reportUri);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'recent-row';
    btn.disabled = !targetUri;
    btn.title = isReport
      ? `Open readable Markdown report for ${runLabel} (${statusLabel})`
      : targetUri
        ? `Open raw run log for ${runLabel} (${statusLabel})`
        : `${runLabel} (${statusLabel}) - no report or log available`;
    btn.setAttribute(
      'aria-label',
      `${family.toUpperCase()} ${runLabel}, ${statusLabel}, ${isReport ? 'open Markdown report' : targetUri ? 'open log' : 'no file available'}`,
    );
    btn.addEventListener('click', () => openFileInAuxPane(targetUri));

    const mainRow = mk('div', 'recent-main');
    const dot = mk('span', `dot ${statusToDotClass(run.status)}`);
    dot.setAttribute('aria-hidden', 'true');
    mainRow.appendChild(dot);

    mainRow.appendChild(createFamilyBadge(family, true));
    mainRow.appendChild(mk('span', 'row-name', runLabel, runLabel));

    if (isReport || targetUri) {
      const kind = mk('span', 'row-kind', isReport ? 'MD' : 'LOG');
      kind.setAttribute('aria-hidden', 'true');
      mainRow.appendChild(kind);
    }
    btn.appendChild(mainRow);

    const subRow = mk('div', 'recent-sub');
    const badges = mk('div', 'recent-badges');
    const modelTag = formatJobModelTag({ ...run, family });
    if (modelTag) {
      badges.appendChild(mk('span', 'job-tag job-tag-model recent-model', modelTag.text, modelTag.title));
    }
    if (run.fallbackApplied === true) {
      badges.appendChild(
        mk('span', 'job-tag job-tag-mini job-tag-fallback', 'FB', run.fallbackReason || 'Downgraded by quota policy'),
      );
    }
    if (badges.childElementCount > 0) {
      subRow.appendChild(badges);
    }

    const stats = mk('div', 'recent-stats');
    stats.appendChild(mk('span', 'row-stat tabular', formatDurationSec(run.elapsedSec)));
    stats.appendChild(mk('span', 'row-stat tabular', formatHitRate(run.hitRate, 0)));
    stats.appendChild(mk('span', 'row-time tabular', formatRelativeTime(run.finishedAt)));
    subRow.appendChild(stats);
    btn.appendChild(subRow);

    el.recentList.appendChild(btn);
  }
}

function setPluginDrawerOpen(nextOpen) {
  pluginDrawerOpen = Boolean(nextOpen);
  el.pluginDrawer.hidden = !pluginDrawerOpen;
  el.btnPluginManage.setAttribute('aria-expanded', String(pluginDrawerOpen));
}

function renderPluginFooter(state) {
  const plugin = state && state.plugin;
  if (!plugin || typeof plugin !== 'object') {
    el.pluginFooter.hidden = true;
    return;
  }

  el.pluginFooter.hidden = false;
  const version = plugin.version ? `v${plugin.version}` : 'v1.3.0';
  const mode = plugin.mode || 'repo';
  const hasUpdate = Boolean(plugin.updateAvailable);

  el.pluginVersionText.textContent = `${version} · ${mode}`;
  el.pluginVersionText.title = plugin.pluginRoot || '';
  el.pluginUpdatePill.hidden = !hasUpdate;

  el.pluginDrawerMode.textContent = mode;
  const rootPath = plugin.pluginRoot || '--';
  el.pluginDrawerRoot.textContent = rootPath;
  el.pluginDrawerRoot.title = rootPath;

  const sourcePath = plugin.sourceDir || '';
  const showSource = Boolean(sourcePath && sourcePath !== plugin.pluginRoot);
  el.pluginDrawerSourceRow.hidden = !showSource;
  if (showSource) {
    el.pluginDrawerSource.textContent = sourcePath;
    el.pluginDrawerSource.title = sourcePath;
  }

  el.pluginUpdateNote.hidden = !hasUpdate;

  const cmds = plugin.commands || {};
  const cmdButtons = [
    [el.btnCopyCmdUpdate, cmds.update],
    [el.btnCopyCmdUninstall, cmds.uninstall],
    [el.btnCopyCmdManage, cmds.manage],
  ];
  for (const [btn, cmd] of cmdButtons) {
    btn.disabled = !cmd;
    btn.title = cmd || 'Command unavailable';
  }
}

function renderState(state) {
  currentState = state;
  el.viewLoading.hidden = true;
  renderStatusBar(state);
  renderPluginFooter(state);

  const signedIn = Boolean(state.auth && state.auth.signedIn);
  if (!signedIn) {
    el.viewMain.hidden = true;
    el.viewAuth.hidden = false;
    renderAuthView(state);
    stopActivePoll();
    return;
  }

  // Signed in — clear any pending auth hints & auth polling
  pendingAuthUrl = null;
  pendingDeviceCode = null;
  stopAuthPoll();

  el.viewAuth.hidden = true;
  el.viewMain.hidden = false;

  renderModelAndEffort(state);
  renderQuota(state);
  renderCache(state);
  renderActive(state);
  renderThreads(state);
  renderRecent(state);

  syncAdaptivePolling(state);
}

// Adaptive Polling (ZERO polling when idle; 1.5s interval ONLY while running jobs exist)
function hasRunningJobs(state) {
  if (!state || !state.auth || !state.auth.signedIn) return false;
  return Array.isArray(state.activeJobs) && state.activeJobs.some((j) => j.status === 'running');
}

function stopActivePoll() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function syncAdaptivePolling(state) {
  if (hasRunningJobs(state)) {
    if (!pollTimer) {
      pollTimer = setInterval(() => {
        if (!isHiddenFrame()) {
          refreshState({ silent: true });
        }
      }, ACTIVE_POLL_INTERVAL_MS);
    }
  } else {
    stopActivePoll();
  }
}

function stopAuthPoll() {
  if (authPollTimer) {
    clearInterval(authPollTimer);
    authPollTimer = null;
  }
}

// Single Aggregated State Query with in-flight guard
async function refreshState({ silent = false } = {}) {
  if (inFlight) return;
  inFlight = true;
  if (!silent) {
    el.btnRefresh.classList.add('spinning');
  }

  try {
    const result = await app.callServerTool({
      name: 'app_get_state',
      arguments: {},
    });
    const payload = extractToolPayload(result);
    if (isFullConsoleState(payload)) {
      renderState(payload);
    } else if (!silent) {
      showToast('Unexpected state payload from server', { variant: 'warning' });
    }
  } catch (err) {
    if (!silent) {
      const msg = err && err.message ? err.message : 'Failed to load state';
      showToast(msg, { variant: 'error' });
    }
  } finally {
    inFlight = false;
    el.btnRefresh.classList.remove('spinning');
  }
}

// Immediate Persistence for Preferences (no ui/resource-teardown in AGY)
async function persistPreferences(patch) {
  try {
    await app.callServerTool({
      name: 'app_set_preferences',
      arguments: patch,
    });
    await refreshState({ silent: true });
  } catch (err) {
    const msg = err && err.message ? err.message : 'Failed to save preference';
    showToast(msg, { variant: 'error' });
    await refreshState({ silent: true });
  }
}

async function runControlAction(action, params = {}, triggerEl = null) {
  if (triggerEl) triggerEl.disabled = true;
  try {
    const res = await app.callServerTool({
      name: 'app_control',
      arguments: { action, ...params },
    });
    const payload = extractToolPayload(res);
    if (payload && payload.error) {
      showToast(payload.error, { variant: 'error' });
    }
    await refreshState({ silent: true });
  } catch (err) {
    const msg = err && err.message ? err.message : `Action ${action} failed`;
    showToast(msg, { variant: 'error' });
  } finally {
    if (triggerEl) triggerEl.disabled = false;
  }
}

async function handleSignIn() {
  el.btnSignIn.disabled = true;
  const canOpenLink = Boolean(hostCapabilities && hostCapabilities.openLinks);
  try {
    const res = await app.callServerTool({
      name: 'app_auth_login',
      arguments: canOpenLink ? {} : { deviceCode: true },
    });
    const payload = extractToolPayload(res) || {};

    if (payload.alreadySignedIn) {
      await refreshState();
      return;
    }

    pendingAuthUrl = payload.authUrl || payload.pendingUrl || null;
    pendingDeviceCode = payload.deviceCode || null;

    if (currentState) {
      renderAuthView(currentState);
    }

    if (canOpenLink && pendingAuthUrl && /^https?:\/\//i.test(pendingAuthUrl)) {
      try {
        await app.openLink({ url: pendingAuthUrl });
      } catch {
        // Fallback URL box is already rendered
      }
    }

    if (payload.message && !pendingAuthUrl && !pendingDeviceCode) {
      showToast(payload.message, { variant: 'neutral', durationMs: 5000 });
    }

    // Briefly poll auth completion (max 2 minutes) only while waiting on interactive sign-in
    stopAuthPoll();
    let ticks = 0;
    authPollTimer = setInterval(async () => {
      ticks += 1;
      if (ticks > 40) {
        stopAuthPoll();
        return;
      }
      if (!isHiddenFrame()) {
        await refreshState({ silent: true });
      }
    }, AUTH_POLL_INTERVAL_MS);
  } catch (err) {
    const msg = err && err.message ? err.message : 'Failed to start login';
    showToast(msg, { variant: 'error' });
  } finally {
    el.btnSignIn.disabled = false;
  }
}

// Wire DOM interactions
el.btnRefresh.addEventListener('click', () => refreshState());

el.btnClearCooldown.addEventListener('click', () =>
  runControlAction('clear_cooldown', {}, el.btnClearCooldown),
);

el.btnSignIn.addEventListener('click', handleSignIn);

el.btnCopyCode.addEventListener('click', () => {
  const code = (currentState && currentState.auth && currentState.auth.deviceCode) || pendingDeviceCode;
  copyText(code, 'Device code copied');
});

el.btnCopyUrl.addEventListener('click', () => {
  const url = (currentState && currentState.auth && currentState.auth.pendingUrl) || pendingAuthUrl;
  copyText(url, 'Sign-in URL copied');
});

el.btnOpenUrl.addEventListener('click', async () => {
  const url = (currentState && currentState.auth && currentState.auth.pendingUrl) || pendingAuthUrl;
  if (url && hostCapabilities && hostCapabilities.openLinks) {
    try {
      await app.openLink({ url });
    } catch {
      copyText(url, 'Sign-in URL copied');
    }
  }
});

el.selectModel.addEventListener('change', () => {
  const val = el.selectModel.value;
  if (currentState && currentState.models) {
    const models = currentState.models;
    if (val === '') {
      models.pinned = null;
      models.selected = models.defaultModel || '';
    } else {
      models.pinned = val;
      models.selected = val;
    }
    const effectiveModelId = models.pinned || models.defaultModel || models.selected || '';
    renderEffortControl(models, effectiveModelId);
    renderQuotaPolicy(currentState);
  }
  persistPreferences({ selectedModel: val === '' ? null : val });
});

el.effortGroup.addEventListener('keydown', (event) => {
  const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'];
  if (!keys.includes(event.key)) return;
  const buttons = [...el.effortGroup.querySelectorAll('.seg-btn:not(:disabled)')];
  if (buttons.length === 0) return;
  const idx = buttons.indexOf(document.activeElement);
  if (idx === -1) return;
  event.preventDefault();
  const delta = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1;
  const next = buttons[(idx + delta + buttons.length) % buttons.length];
  next.focus();
});

el.effortGroup.addEventListener('click', (event) => {
  const btn = event.target.closest('.seg-btn');
  if (!btn || btn.disabled) return;
  const defaultEffort = btn.dataset.effort;
  if (!defaultEffort) return;

  // Optimistic UI update
  const buttons = el.effortGroup.querySelectorAll('.seg-btn');
  for (const b of buttons) {
    const active = b === btn;
    b.classList.toggle('active', active);
    b.setAttribute('aria-checked', String(active));
  }
  if (currentState && currentState.models) {
    currentState.models.effort = defaultEffort;
  }
  persistPreferences({ defaultEffort });
});

el.btnQuotaPolicy.addEventListener('click', () => {
  setQuotaPolicyDrawerOpen(!quotaPolicyDrawerOpen);
});

function readQuotaPolicyFromInputs() {
  const prev = normalizeQuotaPolicy(currentState && currentState.quota && currentState.quota.policy);
  const codexLowQuotaPct = clampInt(el.inputCodexLow.value, 1, 80, prev.codexLowQuotaPct);
  const codexCriticalQuotaPct = clampInt(el.inputCodexCrit.value, 1, 50, prev.codexCriticalQuotaPct);
  const agyLowQuotaPct = clampInt(el.inputAgyLow.value, 1, 80, prev.agyLowQuotaPct);

  el.inputCodexLow.value = String(codexLowQuotaPct);
  el.inputCodexCrit.value = String(codexCriticalQuotaPct);
  el.inputAgyLow.value = String(agyLowQuotaPct);

  return {
    codexLowQuotaPct,
    codexCriticalQuotaPct,
    codexFallbackModel: el.selectCodexFallbackModel.value || null,
    codexFallbackEffort: el.selectCodexFallbackEffort.value || prev.codexFallbackEffort,
    agyLowQuotaPct,
    agyFallbackSubagentModel: el.selectAgyFallback.value || prev.agyFallbackSubagentModel,
  };
}

function handleQuotaPolicyChange(event) {
  const quotaPolicy = readQuotaPolicyFromInputs();
  if (event && event.target === el.selectCodexFallbackModel && currentState) {
    const models = currentState.models || {};
    const targetModelId =
      quotaPolicy.codexFallbackModel || models.pinned || models.defaultModel || models.selected || '';
    quotaPolicy.codexFallbackEffort = resolveFallbackEffortForModel(
      models,
      targetModelId,
      quotaPolicy.codexFallbackEffort,
    );
  }
  if (currentState) {
    currentState.quota = currentState.quota || {};
    currentState.quota.policy = quotaPolicy;
    renderQuota(currentState);
  }
  persistPreferences({ quotaPolicy });
}

for (const ctrl of [
  el.inputCodexLow,
  el.inputCodexCrit,
  el.selectCodexFallbackModel,
  el.selectCodexFallbackEffort,
  el.inputAgyLow,
  el.selectAgyFallback,
]) {
  ctrl.addEventListener('change', handleQuotaPolicyChange);
}

el.toastCopy.addEventListener('click', () => {
  if (toastCopyValue) {
    copyText(toastCopyValue, 'Path copied');
  }
});

el.toastClose.addEventListener('click', hideToast);

el.btnPluginManage.addEventListener('click', () => {
  setPluginDrawerOpen(!pluginDrawerOpen);
});

el.pluginUpdatePill.addEventListener('click', () => {
  setPluginDrawerOpen(true);
});

el.pluginDrawer.addEventListener('click', async (event) => {
  const btn = event.target.closest('button[data-cmd]');
  if (!btn || btn.disabled) return;
  const key = btn.dataset.cmd;
  const cmd = currentState && currentState.plugin && currentState.plugin.commands && currentState.plugin.commands[key];
  if (!cmd) return;
  const copied = await copyText(cmd, 'Command copied', { silent: true });
  if (copied) {
    const prevTimer = copyResetTimers.get(btn);
    if (prevTimer) clearTimeout(prevTimer);
    btn.textContent = 'Copied';
    const nextTimer = setTimeout(() => {
      btn.textContent = 'Copy';
      copyResetTimers.delete(btn);
    }, 1600);
    copyResetTimers.set(btn, nextTimer);
  }
});

// Visibility & resize wakeup (handles 0x0 hidden aux_pane iframe)
document.addEventListener('visibilitychange', () => {
  if (!isHiddenFrame() && currentState) {
    refreshState({ silent: true });
  }
});

let wasHidden = false;
window.addEventListener('resize', () => {
  const nowHidden = isHiddenFrame();
  if (wasHidden && !nowHidden && currentState) {
    refreshState({ silent: true });
  }
  wasHidden = nowHidden;
});

// Register ALL MCP App lifecycle handlers BEFORE app.connect()
app.ontoolinput = () => {
  if (!currentState) {
    el.viewLoading.hidden = false;
  }
};

app.ontoolresult = (result) => {
  const payload = extractToolPayload(result);
  if (isFullConsoleState(payload)) {
    renderState(payload);
  } else {
    refreshState({ silent: true });
  }
};

app.onhostcontextchanged = (ctx) => {
  applyHostContext(ctx);
};

// Connect & initialize
async function init() {
  try {
    await app.connect();
    hostCapabilities = app.getHostCapabilities() || {};
    applyHostContext(app.getHostContext());
    await refreshState();
  } catch (err) {
    el.viewLoading.hidden = true;
    el.statusDot.className = 'dot dot-error';
    el.statusLabel.textContent = 'Error';
    const msg = err && err.message ? err.message : 'Host connection failed';
    showToast(msg, { variant: 'error', durationMs: 0 });
  }
}

init();
