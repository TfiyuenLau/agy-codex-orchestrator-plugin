import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { getActiveSuperagentInfo, syncAgySubagentsState } from './agy-subagents.mjs';
import { createDriverManager, isRateLimitSignal } from './driver/interface.mjs';
import {
  buildClosedWorldPrompt,
  buildHandoffCard,
  buildNoOpNudgePrompt,
  evaluateExecutionOutcome,
  shouldRotateThread,
} from './guard-policy.mjs';
import { sortActiveJobs } from './hooks/common.mjs';
import { isWindows, normalizePathForCompare, spawnSafe, toFileUri } from './platform.mjs';
import { createStateStore, DEFAULT_QUOTA_POLICY, normalizeQuotaPolicy } from './state-store.mjs';
import { buildExecutionReceipt, buildReadableRunReport, createLogOffloader, formatHeartbeat } from './summarizer.mjs';
import { createWorktreeManager } from './worktree-manager.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const UI_RESOURCE_URI = 'ui://codex/console.html';
export const UI_MIME_TYPE = 'text/html;profile=mcp-app';

const FALLBACK_UI_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Codex Console</title></head>
<body style="font-family:var(--font-sans,system-ui,sans-serif);background:var(--color-background-primary,#fff);color:var(--color-text-primary,#1d1f21);padding:12px;">
  <p>Codex Console UI bundle not found. Run <code>npm run build:ui</code> inside <code>bridge/</code>.</p>
</body>
</html>`;

function parseIntEnv(env, key, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = env?.[key];
  const parsed = Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export function parseDataDirArg(argv = process.argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    if (arg.startsWith('--data-dir=')) {
      return arg.slice('--data-dir='.length).trim() || undefined;
    }
    if (arg === '--data-dir' && argv[i + 1]) {
      return String(argv[i + 1]).trim() || undefined;
    }
  }
  return undefined;
}

function makeToolResult(payload, { isError = false, textOverride = null } = {}) {
  const text =
    typeof textOverride === 'string'
      ? textOverride
      : typeof payload === 'string'
        ? payload
        : JSON.stringify(payload);
  const res = {
    content: [{ type: 'text', text }],
  };
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    res.structuredContent = payload;
  }
  if (isError) {
    res.isError = true;
  }
  return res;
}

function generateJobId() {
  return `job_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

function normalizeContractInput(args = {}) {
  const nested = args.contract && typeof args.contract === 'object' ? args.contract : {};
  const objective = nested.objective ?? args.objective ?? '';
  const targetFiles = Array.isArray(nested.targetFiles)
    ? nested.targetFiles
    : Array.isArray(args.targetFiles)
      ? args.targetFiles
      : [];
  const interfaceContract = nested.interfaceContract ?? args.interfaceContract ?? '';
  const nonGoals = Array.isArray(nested.nonGoals)
    ? nested.nonGoals
    : Array.isArray(args.nonGoals)
      ? args.nonGoals
      : [];
  const verifyCommand = nested.verifyCommand ?? args.verifyCommand ?? '';
  const replanIf = Array.isArray(nested.replanIf)
    ? nested.replanIf
    : Array.isArray(args.replanIf)
      ? args.replanIf
      : [];
  const criteria = nested.criteria ?? args.criteria ?? '';
  const targetDiff = nested.targetDiff ?? args.targetDiff ?? '';

  return {
    objective: String(objective || '').trim(),
    targetFiles: targetFiles.map((f) => String(f)).filter(Boolean),
    interfaceContract: String(interfaceContract || '').trim(),
    nonGoals: nonGoals.map((g) => String(g)).filter(Boolean),
    verifyCommand: String(verifyCommand || '').trim(),
    replanIf: replanIf.map((r) => String(r)).filter(Boolean),
    criteria,
    targetDiff: String(targetDiff || '').trim(),
  };
}

function resolveEffort({
  requested, configured, mode, supportedEfforts = [], quotaPressure, defaultReasoningEffort, policy,
}) {
  const pinned = configured?.trim().toLowerCase();
  const override = requested?.trim().toLowerCase();
  const supported = (id) => !supportedEfforts.length || supportedEfforts.some((effort) => effort.id === id);
  const fallback = defaultReasoningEffort || 'medium';
  if (pinned && pinned !== 'auto') return supported(pinned) ? pinned : fallback;
  if (override && override !== 'auto') return supported(override) ? override : fallback;

  const constrained = quotaPressure === 'low' || quotaPressure === 'critical';
  const configuredFallback = policy?.codexFallbackEffort?.trim().toLowerCase() || 'high';
  const automaticDefault = mode === 'review' ? 'high' : (constrained ? configuredFallback : 'medium');
  const automatic = constrained ? configuredFallback : automaticDefault;
  return [automatic, ...(constrained ? ['high', 'medium'] : []), automaticDefault, fallback].find(supported) ?? supportedEfforts[0]?.id;
}

export function parseAgyUsageOutput(text, policy = DEFAULT_QUOTA_POLICY, nowMs = Date.now()) {
  if (!text || typeof text !== 'string') return null;
  const gemini = {
    fiveHourRemainingPct: null,
    fiveHourResetsInSec: null,
    weeklyRemainingPct: null,
    weeklyResetsInSec: null,
  };
  const claudeGpt = {
    fiveHourRemainingPct: null,
    fiveHourResetsInSec: null,
    weeklyRemainingPct: null,
    weeklyResetsInSec: null,
  };
  let parsedAny = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols = line.split('\t').map((c) => c.trim());
    if (cols.length < 3) continue;
    const [group, label, pctRaw, resetRaw] = cols;
    const pctMatch = /^(\d+(?:\.\d+)?)%$/.exec(pctRaw);
    if (!pctMatch) continue;
    const pct = Math.max(0, Math.min(100, Math.round(Number(pctMatch[1]))));

    let resetsInSec = null;
    if (resetRaw) {
      const ts = Date.parse(resetRaw);
      if (Number.isFinite(ts) && ts > 86400 * 1000 * 365) {
        resetsInSec = Math.max(0, Math.round((ts - nowMs) / 1000));
      }
    }

    const target = /gemini/i.test(group)
      ? gemini
      : /claude|gpt/i.test(group)
        ? claudeGpt
        : null;
    if (!target) continue;

    if (/five\s*hour|5h/i.test(label)) {
      target.fiveHourRemainingPct = pct;
      target.fiveHourResetsInSec = resetsInSec;
      parsedAny = true;
    } else if (/weekly|7d|week/i.test(label)) {
      target.weeklyRemainingPct = pct;
      target.weeklyResetsInSec = resetsInSec;
      parsedAny = true;
    }
  }

  if (!parsedAny) return null;
  const agyLow = Number(policy?.agyLowQuotaPct) || DEFAULT_QUOTA_POLICY.agyLowQuotaPct;
  const agyCrit = Math.min(10, agyLow);
  const minGemini = Math.min(
    gemini.fiveHourRemainingPct ?? Infinity,
    gemini.weeklyRemainingPct ?? Infinity,
  );
  const pressure = !Number.isFinite(minGemini)
    ? 'normal'
    : minGemini <= agyCrit
      ? 'critical'
      : minGemini <= agyLow
        ? 'low'
        : 'normal';

  return {
    source: 'agy-cli',
    gemini,
    claudeGpt,
    pressure,
  };
}

function resolveAgyCommand(env = process.env) {
  const override = env?.AGY_CLI_PATH?.trim();
  if (override) return override;
  if (isWindows) {
    const localAppData = env?.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const winCandidate = path.join(localAppData, 'agy', 'bin', 'agy.exe');
    if (fs.existsSync(winCandidate)) return winCandidate;
  } else {
    const homeCandidate = path.join(os.homedir(), '.local', 'bin', 'agy');
    if (fs.existsSync(homeCandidate)) return homeCandidate;
  }
  return 'agy';
}

function runAgyUsageCommand(env = process.env, timeoutMs = 12000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (out) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(out);
    };
    let child;
    try {
      child = spawnSafe(resolveAgyCommand(env), ['usage'], {
        env,
        stdio: ['ignore', 'pipe', 'ignore'],
        useShell: false,
      });
    } catch {
      resolve(null);
      return;
    }
    const chunks = [];
    let bytes = 0;
    child.stdout?.on('data', (chunk) => {
      if (bytes < 16384) {
        chunks.push(chunk);
        bytes += chunk.length;
      }
    });
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      finish(null);
    }, timeoutMs);
    timer.unref?.();
    child.on('error', () => finish(null));
    child.on('close', (code) => {
      if (code !== 0) {
        finish(null);
        return;
      }
      finish(Buffer.concat(chunks).toString('utf8'));
    });
  });
}

function quotaWindow(window) {
  const usedPercent = window?.usedPercent ?? null;
  return {
    usedPercent,
    remainingPercent: usedPercent == null ? null : Math.max(0, Math.min(100, 100 - usedPercent)),
    resetsInSec: window?.resetsInSec ?? null,
  };
}

function quotaSnapshot(rateLimits) {
  const official = rateLimits?.source === 'official'
    && (rateLimits.fiveHour?.usedPercent != null || rateLimits.weekly?.usedPercent != null);
  return {
    source: official ? 'official' : 'local',
    fiveHour: quotaWindow(official ? rateLimits.fiveHour : null),
    weekly: quotaWindow(official ? rateLimits.weekly : null),
  };
}

function computeQuotaAdvisory({ quota, circuit, supportedEfforts = [], policy = DEFAULT_QUOTA_POLICY, agyQuota = null }) {
  const fiveHourRemainingPct = quota.fiveHour.remainingPercent;
  const weeklyRemainingPct = quota.weekly.remainingPercent;
  const minRemaining = Math.min(fiveHourRemainingPct ?? Infinity, weeklyRemainingPct ?? Infinity);
  const cooldown = circuit.status === 'cooldown';
  const { codexLowQuotaPct, codexCriticalQuotaPct, codexFallbackModel, codexFallbackEffort } = policy;
  const pressure = cooldown || minRemaining <= codexCriticalQuotaPct
    ? 'critical'
    : minRemaining <= codexLowQuotaPct ? 'low' : 'normal';
  const targetFallbackEffort = codexFallbackEffort || 'high';
  const candidates = pressure === 'normal' ? [] : [targetFallbackEffort, 'high', 'medium', 'low'];
  const recommendedMaxEffort = candidates.find((id) =>
    !supportedEfforts.length || supportedEfforts.some((effort) => effort.id === id),
  ) ?? null;
  let advisory = quota.source === 'official'
    ? `Quota remaining is above ${codexLowQuotaPct}% in the reported windows.`
    : 'Official quota is unavailable.';
  if (cooldown) {
    advisory = 'Rate-limit cooldown is active. Wait for it to clear before starting a new run.';
  } else if (pressure !== 'normal') {
    advisory = `Quota remaining is ${minRemaining.toFixed(1)}% in the tightest window.`;
    if (pressure === 'low' && codexFallbackModel) advisory += ` Configured fallback model is ${codexFallbackModel}.`;
    if (recommendedMaxEffort) advisory += ` Configured low-quota effort is ${recommendedMaxEffort}.`;
  }
  return {
    source: quota.source,
    fiveHourRemainingPct,
    weeklyRemainingPct,
    fiveHourResetsInSec: quota.fiveHour.resetsInSec,
    weeklyResetsInSec: quota.weekly.resetsInSec,
    pressure,
    recommendedMaxEffort,
    advisory,
    policy,
    ...(agyQuota ? { agy: agyQuota } : {}),
  };
}

function receiptQuota({ pressure, advisory }) {
  return pressure === 'normal' ? {} : { quotaPressure: pressure, quotaAdvisory: advisory };
}

function runArtifacts({ logPath = null, diffPath = null, reportPath = null, logUri, diffUri, reportUri }) {
  return {
    logPath,
    diffPath,
    reportPath,
    logUri: logUri || (logPath ? toFileUri(logPath) : null),
    diffUri: diffUri || (diffPath ? toFileUri(diffPath) : null),
    reportUri: reportUri || (reportPath ? toFileUri(reportPath) : null),
  };
}

function modelTelemetry(run, family = run.family || 'codex') {
  return {
    family,
    model: run.model || null,
    requestedModel: run.requestedModel || null,
    resolvedModel: run.resolvedModel || null,
    effort: run.effort || null,
    fallbackApplied: Boolean(run.fallbackApplied),
    fallbackReason: run.fallbackReason || null,
  };
}

function runVerifyCommand(command, cwd, { extraPath = null, timeoutMs = 60000, signal = null } = {}) {
  const trimmed = String(command || '').trim();
  if (!trimmed || /^none\b/i.test(trimmed)) {
    return Promise.resolve({ command: trimmed || 'none', passed: true, skipped: true, exitCode: 0, output: '' });
  }

  return new Promise((resolve) => {
    const env = { ...process.env };
    if (extraPath) {
      const sep = isWindows ? ';' : ':';
      const pathKey =
        Object.keys(env).find((k) => k.toLowerCase() === 'path') || (isWindows ? 'Path' : 'PATH');
      env[pathKey] = env[pathKey] ? `${extraPath}${sep}${env[pathKey]}` : extraPath;
    }

    const shellCmd = isWindows ? process.env.ComSpec || 'cmd.exe' : 'sh';
    const shellArgs = isWindows ? ['/d', '/s', '/c', trimmed] : ['-c', trimmed];
    const child = spawnSafe(shellCmd, shellArgs, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      useShell: false,
    });

    const chunks = [];
    let totalBytes = 0;
    const MAX_CAPTURE = 16384;
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const collect = (buf) => {
      if (totalBytes < MAX_CAPTURE) {
        chunks.push(buf);
        totalBytes += buf.length;
      }
    };

    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);

    const onAbort = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      finish({
        command: trimmed,
        passed: false,
        exitCode: -1,
        output: 'Verification aborted.',
      });
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      finish({
        command: trimmed,
        passed: false,
        exitCode: 124,
        output: `Verification timed out after ${Math.round(timeoutMs / 1000)}s.`,
      });
    }, timeoutMs);
    timer.unref?.();

    child.on('error', (err) => {
      finish({
        command: trimmed,
        passed: false,
        exitCode: -1,
        output: err?.message || 'Failed to spawn verifyCommand.',
      });
    });

    child.on('close', (code) => {
      const output = Buffer.concat(chunks).toString('utf8').trim();
      finish({
        command: trimmed,
        passed: code === 0,
        exitCode: code ?? 1,
        output,
      });
    });
  });
}

function buildCacheAndLocalQuota(metrics, sessionStartMs) {
  const now = Date.now();
  const fiveHoursAgo = now - 5 * 60 * 60 * 1000;
  const sevenDaysAgo = now - 7 * 24 * 60 * 60 * 1000;

  let fiveHourCalls = 0;
  let fiveHourTokens = 0;
  let weeklyCalls = 0;
  let weeklyTokens = 0;

  let sessionInput = 0;
  let sessionCached = 0;
  let sevenDayInput = 0;
  let sevenDayCached = 0;

  const dayBuckets = Array.from({ length: 7 }, () => ({ input: 0, cached: 0 }));
  const dayMs = 24 * 60 * 60 * 1000;

  for (const m of metrics) {
    const ts =
      typeof m.timestamp === 'number'
        ? m.timestamp
        : Date.parse(m.timestamp || m.isoTime || 0) || 0;
    const inputTokens = Number(m.inputTokens ?? m.usage?.inputTokens ?? 0) || 0;
    const cachedInputTokens =
      Number(m.cachedInputTokens ?? m.usage?.cachedInputTokens ?? 0) || 0;
    const outputTokens = Number(m.outputTokens ?? m.usage?.outputTokens ?? 0) || 0;
    const totalTok = inputTokens + outputTokens;

    if (ts >= fiveHoursAgo) {
      fiveHourCalls += 1;
      fiveHourTokens += totalTok;
    }
    if (ts >= sevenDaysAgo) {
      weeklyCalls += 1;
      weeklyTokens += totalTok;
      sevenDayInput += inputTokens;
      sevenDayCached += cachedInputTokens;

      const ageDays = Math.floor((now - ts) / dayMs);
      const idx = 6 - Math.min(6, Math.max(0, ageDays));
      dayBuckets[idx].input += inputTokens;
      dayBuckets[idx].cached += cachedInputTokens;
    }
    if (ts >= sessionStartMs) {
      sessionInput += inputTokens;
      sessionCached += cachedInputTokens;
    }
  }

  const sessionHitRate =
    sessionInput > 0 ? Math.min(1, Math.max(0, sessionCached / sessionInput)) : null;
  const sevenDayHitRate =
    sevenDayInput > 0 ? Math.min(1, Math.max(0, sevenDayCached / sevenDayInput)) : null;
  const dailySparkline = dayBuckets.map((b) =>
    b.input > 0 ? Math.round(Math.min(1, Math.max(0, b.cached / b.input)) * 1000) / 1000 : 0,
  );

  return {
    localQuota: {
      fiveHour: { calls: fiveHourCalls, tokens: fiveHourTokens },
      weekly: { calls: weeklyCalls, tokens: weeklyTokens },
    },
    cache: {
      sessionHitRate,
      sevenDayHitRate,
      dailySparkline,
    },
  };
}

const SOURCE_UPDATE_WATCH_FILES = [
  'plugin.json',
  'hooks.json',
  'mcp_config.json',
  'skills/codex/SKILL.md',
  'bridge/server.mjs',
  'bridge/ui/dist/console.html',
  'bridge/ui/src/app.mjs',
  'bridge/ui/src/styles.css',
  'bridge/package.json',
];

function readJsonFileQuiet(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    return raw.trim() ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function isRegisteredInPluginsJson(pluginRoot, env = process.env) {
  try {
    const pluginsJsonPath =
      env.CODEX_PLUGINS_JSON || path.join(os.homedir(), '.gemini', 'config', 'plugins.json');
    const data = readJsonFileQuiet(pluginsJsonPath);
    if (!data || !Array.isArray(data.entries)) return false;

    const normRoot = normalizePathForCompare(pluginRoot);
    const parentDir = normalizePathForCompare(path.dirname(pluginRoot));
    const baseName = path.basename(pluginRoot).toLowerCase();

    for (const entry of data.entries) {
      if (!entry || typeof entry !== 'object' || typeof entry.path !== 'string') continue;
      const entryPath = normalizePathForCompare(entry.path);
      if (entryPath === normRoot) return true;
      if (entryPath === parentDir) {
        const includes = Array.isArray(entry.include_only)
          ? entry.include_only
          : Array.isArray(entry.includeOnly)
            ? entry.includeOnly
            : null;
        if (!includes || includes.some((item) => String(item || '').toLowerCase() === baseName)) {
          return true;
        }
      }
    }
  } catch {
    // ignore read/parse errors
  }
  return false;
}

export function getPluginLifecycleMetadata({ pluginRoot = null, env = process.env } = {}) {
  const resolvedRoot = path.resolve(
    pluginRoot || (env?.PLUGIN_ROOT && env.PLUGIN_ROOT.trim()) || path.resolve(__dirname, '..'),
  );
  const manifest = readJsonFileQuiet(path.join(resolvedRoot, 'plugin.json')) || {};
  const meta = readJsonFileQuiet(path.join(resolvedRoot, '.install-meta.json'));

  const name = String(meta?.name || manifest.name || 'codex-orchestrator');
  const version = String(manifest.version || meta?.version || '1.2.0');
  const installedAt =
    typeof meta?.installedAt === 'string' && meta.installedAt.trim() ? meta.installedAt : null;

  let mode = 'repo';
  if (meta?.mode === 'copy' || meta?.mode === 'dev-link') {
    mode = meta.mode;
  } else if (isRegisteredInPluginsJson(resolvedRoot, env)) {
    mode = 'dev-link';
  }

  const sourceDir =
    typeof meta?.sourceDir === 'string' && meta.sourceDir.trim()
      ? path.resolve(meta.sourceDir)
      : resolvedRoot;

  let updateAvailable = false;
  if (mode === 'copy' && sourceDir && fs.existsSync(sourceDir)) {
    try {
      const sourceManifest = readJsonFileQuiet(path.join(sourceDir, 'plugin.json'));
      if (sourceManifest?.version && String(sourceManifest.version) !== version) {
        updateAvailable = true;
      } else if (installedAt) {
        const installedMs = Date.parse(installedAt);
        if (Number.isFinite(installedMs)) {
          const thresholdMs = installedMs + 1000;
          for (const rel of SOURCE_UPDATE_WATCH_FILES) {
            const candidate = path.join(sourceDir, ...rel.split('/'));
            try {
              const stat = fs.statSync(candidate);
              if (stat.mtimeMs > thresholdMs) {
                updateAvailable = true;
                break;
              }
            } catch {
              // ignore missing source file
            }
          }
        }
      }
    } catch {
      updateAvailable = false;
    }
  }

  const manageScript = `${sourceDir.replace(/\\/g, '/')}/scripts/manage.mjs`;
  const commands = {
    manage: `node "${manageScript}"`,
    update: `node "${manageScript}" update`,
    uninstall: `node "${manageScript}" uninstall`,
  };

  return {
    name,
    version,
    mode,
    pluginRoot: resolvedRoot,
    sourceDir,
    installedAt,
    updateAvailable,
    commands,
  };
}

export function createCodexBridgeServer({
  dataDir,
  pluginRoot = null,
  driverManager: injectedDriverManager = null,
  stateStore: injectedStateStore = null,
  worktreeManager: injectedWorktreeManager = null,
  env = process.env,
} = {}) {
  const MAX_WAIT_SEC = parseIntEnv(env, 'CODEX_MAX_WAIT_SEC', 45, { min: 1, max: 45 });
  const RECEIPT_MAX_CHARS = parseIntEnv(env, 'CODEX_RECEIPT_MAX_CHARS', 3500, { min: 512, max: 10000 });
  const THREAD_MAX_TURNS = parseIntEnv(env, 'CODEX_THREAD_MAX_TURNS', 6, { min: 1, max: 50 });
  const TASK_MAX_ROUNDS = parseIntEnv(env, 'CODEX_TASK_MAX_ROUNDS', 2, { min: 1, max: 10 });
  const LOCAL_CONCURRENCY = parseIntEnv(env, 'CODEX_LOCAL_CONCURRENCY', 2, { min: 1, max: 16 });
  const COOLDOWN_SEC = parseIntEnv(env, 'CODEX_COOLDOWN_SEC', 1200, { min: 5, max: 86400 });
  const DEFAULT_EFFORT = String(env.CODEX_DEFAULT_EFFORT || 'auto').toLowerCase();
  const DEFAULT_SANDBOX = String(env.CODEX_DEFAULT_SANDBOX || 'workspace-write');
  const THREAD_IDLE_MS = 30 * 60 * 1000;

  const stateStore = injectedStateStore || createStateStore(dataDir);
  stateStore.ensureDirs();
  const worktreeManager = injectedWorktreeManager || createWorktreeManager(stateStore);
  const driverManager = injectedDriverManager || createDriverManager({ stateStore, env });

  const sessionStartMs = Date.now();
  const jobs = new Map(); // jobId -> runtime job state & promise
  const scopeRounds = new Map(); // `${workspaceHash}:${scopeKey}` -> current round count
  let lastOfficialRateLimits = null;
  let lastAuthLoginHint = { pendingUrl: null, deviceCode: null };
  let cachedModels = { available: [], defaultModel: null, fetchedAt: 0 };

  const mcpServer = new McpServer(
    {
      name: 'codex-bridge',
      version: '1.2.0',
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    },
  );

  // --- UI Resource (`ui://codex/console.html`) ---
  function loadUiHtml() {
    const htmlPath = env.CODEX_UI_HTML
      ? path.resolve(env.CODEX_UI_HTML)
      : path.join(__dirname, 'ui', 'dist', 'console.html');
    try {
      if (fs.existsSync(htmlPath)) {
        const content = fs.readFileSync(htmlPath, 'utf8');
        if (content && content.trim().length > 0) {
          return content;
        }
      }
    } catch (err) {
      process.stderr.write(`[codex-bridge] Failed to read UI HTML at ${htmlPath}: ${err?.message || err}\n`);
    }
    return FALLBACK_UI_HTML;
  }

  mcpServer.registerResource(
    'codex-console',
    UI_RESOURCE_URI,
    {
      title: 'codex-orchestrator',
      description: 'Antigravity aux_pane console for monitoring and controlling codex-orchestrator.',
      mimeType: UI_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => ({
      contents: [
        {
          uri: UI_RESOURCE_URI,
          mimeType: UI_MIME_TYPE,
          text: loadUiHtml(),
          _meta: {
            ui: {
              prefersBorder: false,
            },
          },
        },
      ],
    }),
  );

  // --- Helpers ---
  function getRunningJobsCount() {
    let count = 0;
    for (const j of jobs.values()) {
      if (j.status === 'running') count += 1;
    }
    return count;
  }

  function formatElapsedSec(job) {
    if (job.finishedAt && job.startedAtMs) {
      return Math.max(0, Math.round((job.finishedAt - job.startedAtMs) / 1000));
    }
    if (job.startedAtMs) {
      return Math.max(0, Math.round((Date.now() - job.startedAtMs) / 1000));
    }
    return 0;
  }

  function toPersistedActiveJob(job) {
    return {
      jobId: job.jobId,
      conversationId: job.conversationId,
      scopeKey: job.scopeKey,
      cwd: job.cwd,
      mode: job.mode || 'execute',
      objective: job.objective || '',
      targetFiles: Array.isArray(job.targetFiles) ? job.targetFiles.slice(0, 12) : [],
      status: job.status,
      phase: job.phase,
      liveActivity: job.liveActivity,
      timeline: Array.isArray(job.timeline) ? job.timeline.slice(-15) : [],
      reasoningLines: Array.isArray(job.reasoningLines) ? job.reasoningLines.slice(-4) : [],
      messagePreview: job.messagePreview || '',
      liveUsage: job.liveUsage || null,
      elapsedSec: formatElapsedSec(job),
      startedAt: new Date(job.startedAtMs).toISOString(),
      finishedAt: job.finishedAt ? new Date(job.finishedAt).toISOString() : null,
      collected: job.collected,
      threadId: job.threadId,
      ...modelTelemetry(job),
      requestedEffort: job.requestedEffort,
      isolated: job.isolated,
      worktreePath: job.worktreePath,
      worktreeStatus: job.worktreeStatus,
      ...runArtifacts(job),
      filesChanged: job.filesChanged || [],
      insertions: job.insertions ?? 0,
      deletions: job.deletions ?? 0,
    };
  }

  function persistJobState(job) {
    try {
      stateStore.upsertActiveJob(toPersistedActiveJob(job));
    } catch (err) {
      process.stderr.write(`[codex-bridge] upsertActiveJob error: ${err?.message || err}\n`);
    }
  }

  function getUnifiedActiveJobs(agyJobs, { includePending = false } = {}) {
    const now = Date.now();
    const codexJobs = new Map();
    for (const job of stateStore.getActiveJobs()) {
      if (!job?.jobId) continue;
      if (job.status === 'running' || job.collected === false || includePending) codexJobs.set(job.jobId, job);
    }
    for (const job of jobs.values()) {
      if (job.status === 'running' || !job.collected || (includePending && job.worktreeStatus === 'pending_review')) {
        codexJobs.set(job.jobId, toPersistedActiveJob(job));
      }
    }
    const activeJobs = [...codexJobs.values()].map((job) => {
      const startedMs = typeof job.startedAt === 'number' ? job.startedAt : Date.parse(job.startedAt);
      return {
        jobId: job.jobId,
        scopeKey: job.scopeKey || job.jobId,
        mode: job.mode || 'execute',
        ...modelTelemetry(job),
        objective: job.objective || '',
        targetFiles: Array.isArray(job.targetFiles) ? job.targetFiles : [],
        status: job.status,
        phase: job.phase || job.status,
        liveActivity: job.liveActivity || '',
        timeline: Array.isArray(job.timeline) ? job.timeline : [],
        reasoningLines: Array.isArray(job.reasoningLines) ? job.reasoningLines : [],
        messagePreview: job.messagePreview || '',
        liveUsage: job.liveUsage || null,
        elapsedSec: job.status === 'running' && Number.isFinite(startedMs)
          ? Math.max(0, Math.round((now - startedMs) / 1000))
          : Number(job.elapsedSec) || 0,
        startedAtMs: startedMs,
        worktreePath: job.worktreePath || null,
        worktreeStatus: job.worktreeStatus || null,
        ...runArtifacts(job),
      };
    });
    const agyStarts = new Map(agyJobs.allRecords.map((record) => [record.jobId, record.startedAtMs]));
    activeJobs.push(...agyJobs.activeJobs.map((job) => ({ ...job, startedAtMs: agyStarts.get(job.jobId) })));
    return sortActiveJobs(activeJobs, now).map(({ startedAtMs, ...job }) => job);
  }

  function checkCircuitBreaker() {
    const circuit = stateStore.getCircuitState();
    if (circuit.status === 'cooldown' && circuit.cooldownUntil) {
      const untilMs =
        typeof circuit.cooldownUntil === 'number'
          ? circuit.cooldownUntil
          : Date.parse(circuit.cooldownUntil);
      if (Number.isFinite(untilMs) && untilMs > Date.now()) {
        return {
          blocked: true,
          remainingSec: Math.max(1, Math.round((untilMs - Date.now()) / 1000)),
          cooldownUntil: untilMs,
          lastError: circuit.lastError || 'Codex CLI is in rate-limit cooldown.',
        };
      }
    }
    return { blocked: false };
  }

  async function refreshAvailableModels({ force = false } = {}) {
    const now = Date.now();
    if (!force && cachedModels.fetchedAt && now - cachedModels.fetchedAt < 30000) {
      return cachedModels;
    }
    try {
      const res = await driverManager.listModels();
      cachedModels = {
        available: Array.isArray(res?.available) ? res.available : [],
        defaultModel: res?.defaultModel ?? null,
        fetchedAt: Date.now(),
      };
    } catch (err) {
      process.stderr.write(`[codex-bridge] listModels failed: ${err?.message || err}\n`);
    }
    return cachedModels;
  }

  let cachedAgyUsage = { text: null, fetchedAt: 0 };
  let agyUsageInFlight = null;

  function fetchAgyUsageOnce() {
    if (agyUsageInFlight) return agyUsageInFlight;
    agyUsageInFlight = runAgyUsageCommand(env)
      .then((text) => {
        if (text) {
          cachedAgyUsage = { text, fetchedAt: Date.now() };
        } else if (!cachedAgyUsage.fetchedAt) {
          cachedAgyUsage = { text: null, fetchedAt: Date.now() };
        }
        return cachedAgyUsage.text;
      })
      .catch(() => cachedAgyUsage.text)
      .finally(() => {
        agyUsageInFlight = null;
      });
    return agyUsageInFlight;
  }

  async function refreshAgyQuota(policy = normalizeQuotaPolicy(stateStore.getConfig().quotaPolicy), { force = false } = {}) {
    if (env?.CODEX_DISABLE_AGY_USAGE === '1' || env?.CODEX_TEST_OFFLINE === '1') {
      return null;
    }
    const now = Date.now();
    if (!force && cachedAgyUsage.fetchedAt && now - cachedAgyUsage.fetchedAt < 60000) {
      return parseAgyUsageOutput(cachedAgyUsage.text, policy, now);
    }
    // Stale-while-revalidate when we already have a prior snapshot so UI polling stays instant
    if (!force && cachedAgyUsage.text) {
      fetchAgyUsageOnce();
      return parseAgyUsageOutput(cachedAgyUsage.text, policy, now);
    }
    try {
      const text = await fetchAgyUsageOnce();
      return parseAgyUsageOutput(text, policy, Date.now());
    } catch {
      return null;
    }
  }

  async function refreshQuota() {
    try {
      const limits = await driverManager.getRateLimits();
      if (limits) lastOfficialRateLimits = limits;
    } catch {
      // Keep the last official snapshot when the driver cannot refresh quota.
    }
    return quotaSnapshot(lastOfficialRateLimits);
  }

  function getQuotaAdvisory(
    supportedEfforts,
    policy = normalizeQuotaPolicy(stateStore.getConfig().quotaPolicy),
    agyQuota = null,
  ) {
    return computeQuotaAdvisory({
      quota: quotaSnapshot(lastOfficialRateLimits),
      circuit: stateStore.getCircuitState(),
      supportedEfforts,
      policy,
      agyQuota,
    });
  }

  async function startJobExecution(args, { mode = 'execute' } = {}) {
    // 1. Circuit breaker check
    let modelsInfo = cachedModels;
    if (!checkCircuitBreaker().blocked) {
      [modelsInfo] = await Promise.all([refreshAvailableModels(), refreshQuota()]);
    }
    const cb = checkCircuitBreaker();
    if (cb.blocked) {
      const receipt = buildExecutionReceipt({
        jobId: 'cooldown',
        status: 'rate_limited',
        summary: `Codex is in 429 cooldown for ${cb.remainingSec}s (${cb.lastError}). Take over via Gemini subagent or Master.`,
        blockers: [{ category: 'RATE_LIMITED', reason: cb.lastError }],
        escalation: 'ESCALATE_TO_MASTER',
        ...receiptQuota(getQuotaAdvisory()),
        maxChars: RECEIPT_MAX_CHARS,
      });
      return { rejected: true, payload: receipt };
    }

    // 2. Local concurrency semaphore check
    if (getRunningJobsCount() >= LOCAL_CONCURRENCY) {
      const activeIds = [...jobs.values()]
        .filter((j) => j.status === 'running')
        .map((j) => `${j.jobId} (${j.scopeKey})`);
      return {
        rejected: true,
        payload: {
          status: 'busy',
          maxConcurrency: LOCAL_CONCURRENCY,
          activeJobs: activeIds,
          message: `Local Codex concurrency limit (${LOCAL_CONCURRENCY}) reached. Collect or cancel an active job before dispatching another.`,
        },
      };
    }

    const jobId = generateJobId();
    const cwd = path.resolve(String(args.cwd || process.cwd()));
    const scopeKey = String(args.scopeKey || (mode === 'review' ? 'code-review' : 'default')).trim();
    const conversationId = String(args.conversationId || 'default').trim();
    const contract = normalizeContractInput(args);
    const config = stateStore.getConfig();
    const policy = normalizeQuotaPolicy(config.quotaPolicy);
    const initialAdvisory = getQuotaAdvisory(undefined, policy);
    const requestedModel = args.model || config.selectedModel || modelsInfo.defaultModel || null;
    const requestedEffort = args.effort || config.defaultEffort || 'auto';
    let effectiveModel = requestedModel;
    const fallbackModel = policy.codexFallbackModel;
    if (
      !args.model && initialAdvisory.pressure === 'low' && fallbackModel &&
      (modelsInfo.available.length === 0 || modelsInfo.available.some((model) => model.id === fallbackModel))
    ) {
      effectiveModel = fallbackModel;
    }
    const modelInfo = modelsInfo.available.find((model) => model.id === effectiveModel);
    const supportedEfforts = modelInfo?.supportedEfforts;
    const effortOptions = {
      requested: args.effort,
      configured: config.defaultEffort,
      mode,
      supportedEfforts,
      defaultReasoningEffort: modelInfo?.defaultReasoningEffort,
      policy,
    };
    const effectiveEffort = resolveEffort({ ...effortOptions, quotaPressure: initialAdvisory.pressure });
    const fallbackChanges = [];
    if (initialAdvisory.pressure === 'low') {
      if (requestedModel !== effectiveModel) {
        fallbackChanges.push(`model ${requestedModel || 'CLI default'} → ${effectiveModel}`);
      }
      const normalEffort = resolveEffort(effortOptions);
      if (normalEffort !== effectiveEffort) {
        fallbackChanges.push(`effort ${normalEffort || 'CLI default'} → ${effectiveEffort}`);
      }
    }
    const fallbackApplied = fallbackChanges.length > 0;
    const fallbackReason = fallbackApplied ? `Low Codex quota: ${fallbackChanges.join(', ')}` : null;
    const sandbox = mode === 'review' ? 'read-only' : String(args.sandbox || DEFAULT_SANDBOX);
    const isolated = mode === 'review' ? false : Boolean(args.isolated);

    const workspaceHash = stateStore.hashWorkspace(cwd);
    const scopeId = `${workspaceHash}:${conversationId}:${scopeKey}`;
    const currentRound = Number.isFinite(Number(args.round))
      ? Math.max(1, Math.floor(Number(args.round)))
      : (scopeRounds.get(scopeId) || 0) + 1;

    // 3. Thread lookup & lossless rotation (strictly scoped to Master conversationId)
    const existingThread = stateStore.getThread(workspaceHash, scopeKey, conversationId);
    const rotation = shouldRotateThread(existingThread, {
      maxTurns: THREAD_MAX_TURNS,
      idleMs: THREAD_IDLE_MS,
      targetModel: effectiveModel,
    });

    let threadId = null;
    let handoffSummary = null;
    let rotatedFromThreadId = null;
    if (existingThread && existingThread.threadId && !rotation.rotate) {
      threadId = existingThread.threadId;
    } else if (existingThread && rotation.rotate) {
      rotatedFromThreadId = existingThread.threadId || null;
      handoffSummary = buildHandoffCard(existingThread.recentRuns || []);
    }

    // 4. Snapshot / Isolated Worktree setup
    let execCwd = cwd;
    let worktreePath = null;
    let extraPath = null;
    const canEdit = mode === 'execute' && sandbox !== 'read-only';

    if (canEdit && isolated && (await worktreeManager.isGitRepo(cwd))) {
      const wt = await worktreeManager.createIsolatedWorktree(cwd, jobId);
      worktreePath = wt.worktreePath;
      execCwd = wt.worktreeCwd || wt.worktreePath;
      extraPath = wt.extraPath || null;
    }
    const baselineSnapshot = canEdit && !worktreePath
      ? await worktreeManager.createBaselineSnapshot(cwd, contract.targetFiles, jobId)
      : null;

    // 5. Log offloader & runtime job record
    const offloader = createLogOffloader(stateStore.getRunsDir(), jobId);
    const abortController = new AbortController();

    const job = {
      jobId,
      conversationId,
      scopeKey,
      workspaceHash,
      scopeId,
      cwd,
      execCwd,
      mode,
      sandbox,
      isolated,
      worktreePath,
      worktreeStatus: worktreePath ? 'active' : null,
      extraPath,
      family: 'codex',
      model: effectiveModel,
      requestedModel,
      resolvedModel: effectiveModel,
      requestedEffort,
      effort: effectiveEffort,
      fallbackApplied,
      fallbackReason,
      objective: String(contract.objective || '').trim().slice(0, 240),
      targetFiles: Array.isArray(contract.targetFiles) ? contract.targetFiles.slice(0, 12) : [],
      threadId,
      rotatedFromThreadId,
      rotationReason: rotation.reason,
      round: currentRound,
      status: 'running',
      phase: 'starting',
      liveActivity: 'Starting Codex turn',
      timeline: [],
      reasoningLines: [],
      messagePreview: '',
      liveUsage: null,
      startedAtMs: Date.now(),
      finishedAt: null,
      collected: false,
      ...runArtifacts(offloader),
      filesChanged: [],
      insertions: 0,
      deletions: 0,
      receipt: null,
      abortController,
      promise: null,
    };

    if (worktreePath && typeof worktreeManager.updateWorktreeMeta === 'function') {
      worktreeManager.updateWorktreeMeta(jobId, {
        scopeKey,
        conversationId,
        ...runArtifacts(offloader),
      });
    }

    jobs.set(jobId, job);
    persistJobState(job);

    let lastActivityWriteMs = 0;
    const maybePersistLive = () => {
      const now = Date.now();
      if (now - lastActivityWriteMs >= 500) {
        lastActivityWriteMs = now;
        persistJobState(job);
      }
    };

    const onActivity = (activity) => {
      if (job.status !== 'running') return;
      if (typeof activity === 'string') {
        job.liveActivity = activity;
      } else if (activity && typeof activity === 'object') {
        if (activity.phase) job.phase = String(activity.phase);
        if (activity.liveActivity) job.liveActivity = String(activity.liveActivity);
      }
      maybePersistLive();
    };

    let reasoningBuf = '';
    let messageBuf = '';
    const onEvent = (ev) => {
      offloader.appendEvent(ev);
      if (job.status !== 'running' || !ev || typeof ev !== 'object') return;
      let changed = false;

      const latestTimeline = offloader.getTimeline().slice(-15);
      if (
        latestTimeline.length !== job.timeline.length ||
        latestTimeline[latestTimeline.length - 1] !== job.timeline[job.timeline.length - 1]
      ) {
        job.timeline = latestTimeline;
        changed = true;
      }

      const type = ev.type;
      const params = ev.params && typeof ev.params === 'object' ? ev.params : {};

      if (type === 'item/reasoning/summaryTextDelta' && typeof params.delta === 'string' && params.delta) {
        reasoningBuf = (reasoningBuf + params.delta).slice(-2400);
        const lines = reasoningBuf
          .split(/\r?\n/)
          .map((line) => line.replace(/^\*\*|\*\*$/g, '').trim())
          .filter(Boolean)
          .slice(-4)
          .map((line) => line.slice(0, 140));
        if (lines.length > 0) {
          job.reasoningLines = lines;
          changed = true;
        }
      } else if (type === 'item/agentMessage/delta' && typeof params.delta === 'string' && params.delta) {
        messageBuf = (messageBuf + params.delta).slice(-1200);
        const preview = messageBuf.trim().slice(-280);
        if (preview) {
          job.messagePreview = preview;
          changed = true;
        }
      } else if (type === 'item/completed' || type === 'item.completed') {
        const item = params.item || ev.item;
        if (item && (item.type === 'agentMessage' || item.type === 'agent_message') && typeof item.text === 'string') {
          const preview = item.text.trim().slice(-280);
          if (preview) {
            job.messagePreview = preview;
            changed = true;
          }
        }
      } else if (type === 'thread/tokenUsage/updated') {
        const tokenUsage = params.tokenUsage ?? params.token_usage ?? params;
        const src = tokenUsage?.last ?? tokenUsage?.total ?? tokenUsage;
        if (src && typeof src === 'object') {
          const inputTokens = Number(src.inputTokens ?? src.input_tokens ?? 0) || 0;
          const cachedInputTokens = Number(src.cachedInputTokens ?? src.cached_input_tokens ?? 0) || 0;
          const outputTokens = Number(src.outputTokens ?? src.output_tokens ?? 0) || 0;
          if (inputTokens > 0 || outputTokens > 0) {
            job.liveUsage = { inputTokens, cachedInputTokens, outputTokens };
            changed = true;
          }
        }
      }

      if (changed) {
        maybePersistLive();
      }
    };

    // 6. Launch background execution promise
    job.promise = (async () => {
      let totalUsage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
      let driverUsed = driverManager.getActiveDriverName();
      let finalStatus = 'failed';
      let summary = '';
      let filesChanged = [];
      let diffStat = '';
      let fullDiff = '';
      let insertions = 0;
      let deletions = 0;
      let verification = null;
      let blockers = [];
      let escalation = null;

      try {
        const prompt = buildClosedWorldPrompt({ contract, handoffSummary, mode });
        offloader.appendEvent({
          type: 'job_started',
          jobId,
          scopeKey,
          mode,
          sandbox,
          isolated,
          model: effectiveModel,
          effort: effectiveEffort,
          rotated: rotation.rotate,
          rotationReason: rotation.reason,
        });

        job.phase = 'executing';
        job.liveActivity = mode === 'review' ? 'Reviewing changes' : 'Executing Codex turn';
        persistJobState(job);

        let turnResult = await driverManager.runTurn({
          cwd: execCwd,
          prompt,
          threadId: job.threadId,
          model: effectiveModel,
          effort: effectiveEffort,
          sandbox,
          extraPath,
          onEvent,
          onActivity,
          signal: abortController.signal,
        });

        job.threadId = turnResult.threadId || job.threadId;
        driverUsed = turnResult.driverUsed || driverUsed;
        totalUsage.inputTokens += turnResult.usage?.inputTokens || 0;
        totalUsage.cachedInputTokens += turnResult.usage?.cachedInputTokens || 0;
        totalUsage.outputTokens += turnResult.usage?.outputTokens || 0;
        if (turnResult.rateLimits) {
          lastOfficialRateLimits = turnResult.rateLimits;
        }

        if (abortController.signal.aborted || turnResult.interrupted) {
          finalStatus = 'canceled';
          summary = 'Codex job was canceled before completion.';
        } else if (mode === 'review' || sandbox === 'read-only') {
          finalStatus = 'succeeded';
          summary = turnResult.assistantText || 'Read-only review completed.';
          verification = { command: 'none (read-only)', passed: true, skipped: true };
        } else {
          // Execute mode: compute diff, run verifyCommand, evaluate guard policy
          const runEvaluationPass = async (assistantText, alreadyNudged) => {
            const diffInfo = await worktreeManager.getDiffSummary(cwd, worktreePath, baselineSnapshot);
            filesChanged = diffInfo.filesChanged || [];
            diffStat = diffInfo.diffStat || '';
            fullDiff = diffInfo.fullDiff || '';
            insertions = diffInfo.insertions || 0;
            deletions = diffInfo.deletions || 0;
            offloader.writeDiff(fullDiff);

            let verifyResult = null;
            if (filesChanged.length > 0 && contract.verifyCommand && !/^none\b/i.test(contract.verifyCommand)) {
              job.phase = 'verifying';
              job.liveActivity = `Running ${contract.verifyCommand.slice(0, 64)}`;
              persistJobState(job);
              verifyResult = await runVerifyCommand(contract.verifyCommand, execCwd, {
                extraPath,
                signal: abortController.signal,
              });
              offloader.appendEvent({ type: 'verify_result', ...verifyResult });
            } else {
              verifyResult = {
                command: contract.verifyCommand || 'none',
                passed: true,
                skipped: true,
                exitCode: 0,
              };
            }

            const outcome = evaluateExecutionOutcome({
              changedFiles: filesChanged,
              assistantText,
              verifyResult,
              round: currentRound,
              maxRounds: TASK_MAX_ROUNDS,
              alreadyNudged,
            });
            return { outcome, verifyResult };
          };

          let pass = await runEvaluationPass(turnResult.assistantText, false);

          // Automatic 1x same-thread nudge on no_op_refusal
          if (pass.outcome.action === 'nudge_no_op' && !abortController.signal.aborted) {
            job.phase = 'nudging';
            job.liveActivity = 'Nudging Codex after 0-diff turn';
            persistJobState(job);

            const nudgePrompt = buildNoOpNudgePrompt(contract);
            offloader.appendEvent({ type: 'no_op_nudge', jobId, threadId: job.threadId });

            const nudgeResult = await driverManager.runTurn({
              cwd: execCwd,
              prompt: nudgePrompt,
              threadId: job.threadId,
              model: effectiveModel,
              effort: effectiveEffort,
              sandbox,
              extraPath,
              onEvent,
              onActivity,
              signal: abortController.signal,
            });

            job.threadId = nudgeResult.threadId || job.threadId;
            driverUsed = nudgeResult.driverUsed || driverUsed;
            totalUsage.inputTokens += nudgeResult.usage?.inputTokens || 0;
            totalUsage.cachedInputTokens += nudgeResult.usage?.cachedInputTokens || 0;
            totalUsage.outputTokens += nudgeResult.usage?.outputTokens || 0;
            if (nudgeResult.rateLimits) {
              lastOfficialRateLimits = nudgeResult.rateLimits;
            }
            turnResult = nudgeResult;
            pass = await runEvaluationPass(nudgeResult.assistantText, true);
          }

          verification = pass.verifyResult;
          finalStatus = pass.outcome.status;
          escalation = pass.outcome.escalation;
          if (pass.outcome.blocker) {
            blockers = [pass.outcome.blocker];
          }
          summary =
            turnResult.assistantText ||
            (finalStatus === 'succeeded'
              ? `Updated ${filesChanged.length} file(s).`
              : `Codex finished with status: ${finalStatus}.`);

          if (finalStatus === 'succeeded') {
            scopeRounds.delete(scopeId);
          } else {
            scopeRounds.set(scopeId, currentRound);
          }
        }
      } catch (err) {
        offloader.appendEvent({ type: 'error', message: err?.message || String(err), code: err?.code || null });
        if (isRateLimitSignal(err)) {
          const cooldownSec = err?.retryAfterSec ? Math.max(COOLDOWN_SEC, err.retryAfterSec) : COOLDOWN_SEC;
          stateStore.tripCooldown(cooldownSec, err?.message || 'Rate limited (429)');
          finalStatus = 'rate_limited';
          escalation = 'ESCALATE_TO_MASTER';
          blockers = [{ category: 'RATE_LIMITED', reason: err?.message || 'Codex rate limit reached (429).' }];
          summary = `Codex hit rate limit (429) and entered ${cooldownSec}s cooldown.`;
        } else if (abortController.signal.aborted || err?.name === 'AbortError') {
          finalStatus = 'canceled';
          summary = 'Codex job was canceled.';
        } else {
          finalStatus = 'failed';
          summary = `Codex execution error: ${err?.message || String(err)}`;
          if (currentRound >= TASK_MAX_ROUNDS) {
            escalation = 'ESCALATE_TO_MASTER';
          }
        }
      } finally {
        offloader.close();
      }

      job.timeline = offloader.getTimeline().slice(-15);
      if (totalUsage.inputTokens > 0 || totalUsage.outputTokens > 0) {
        job.liveUsage = { ...totalUsage };
      }
      job.finishedAt = Date.now();
      job.status = finalStatus;
      job.phase = finalStatus;
      job.liveActivity =
        finalStatus === 'succeeded'
          ? `Completed (${filesChanged.length} files)`
          : finalStatus;
      job.filesChanged = filesChanged;
      job.insertions = insertions;
      job.deletions = deletions;

      const elapsedSec = formatElapsedSec(job);
      const hitRate = totalUsage.inputTokens > 0
        ? Math.min(1, Math.max(0, totalUsage.cachedInputTokens / totalUsage.inputTokens))
        : null;
      try {
        const report = buildReadableRunReport({
          jobId,
          status: finalStatus,
          model: effectiveModel,
          effort: effectiveEffort,
          elapsedSec,
          usage: totalUsage,
          hitRate,
          objective: contract.objective,
          summary,
          filesChanged,
          diffStat,
          verification,
          timeline: offloader.getTimeline(),
          logPath: job.logPath,
          diffPath: fs.existsSync(job.diffPath) ? job.diffPath : null,
        });
        // Extend the shared report with allocation telemetry from this server.
        const escape = (value) => String(value).replace(/\s+/g, ' ').replace(/[\\`*_\[\]<>|]/g, '\\$&');
        const allocation = [
          `- **Family**: ${job.family}`,
          `- **Requested Model**: ${escape(job.requestedModel || 'CLI default')}`,
          `- **Resolved Model**: ${escape(job.resolvedModel || 'CLI default')}`,
          ...(job.fallbackApplied ? [`- **Quota Fallback**: ${escape(job.fallbackReason)}`] : []),
        ].join('\n');
        offloader.writeReport(report.replace('\n\n', () => `\n\n${allocation}\n\n`));
      } catch (err) {
        job.reportPath = null;
        job.reportUri = null;
        process.stderr.write(`[codex-bridge] writeReport error: ${err?.message || err}\n`);
      }

      // Mark worktree as pending_review if isolated & edits exist (or failed with worktree still on disk)
      if (worktreePath && fs.existsSync(worktreePath)) {
        job.worktreeStatus = 'pending_review';
        if (typeof worktreeManager.updateWorktreeMeta === 'function') {
          worktreeManager.updateWorktreeMeta(jobId, {
            scopeKey,
            conversationId,
            status: finalStatus,
            filesChanged: filesChanged.length,
            changedFileList: filesChanged,
            insertions,
            deletions,
            ...runArtifacts(job),
          });
        }
      }

      // Update cached thread state (isolated per Master conversationId)
      if (job.threadId && finalStatus !== 'canceled') {
        const prev = rotation.rotate ? null : stateStore.getThread(workspaceHash, scopeKey, conversationId);
        const prevRuns = Array.isArray(prev?.recentRuns) ? prev.recentRuns : [];
        const nextRuns = [
          ...prevRuns.slice(-7),
          { status: finalStatus, filesChanged, summary: summary.slice(0, 140), ...runArtifacts(job) },
        ];
        stateStore.upsertThread({
          workspaceHash,
          scopeKey,
          conversationId,
          threadId: job.threadId,
          model: effectiveModel || prev?.model || null,
          turns: (prev?.turns || 0) + 1,
          totalInputTokens: (prev?.totalInputTokens || 0) + totalUsage.inputTokens,
          totalCachedInputTokens:
            (prev?.totalCachedInputTokens || 0) + totalUsage.cachedInputTokens,
          recentRuns: nextRuns,
          lastUsedAt: new Date(job.finishedAt).toISOString(),
        });
      }

      // Record telemetry metric
      stateStore.appendMetric({
        jobId,
        scopeKey,
        conversationId,
        mode,
        status: finalStatus,
        driverUsed,
        ...modelTelemetry(job),
        requestedEffort: job.requestedEffort,
        inputTokens: totalUsage.inputTokens,
        cachedInputTokens: totalUsage.cachedInputTokens,
        outputTokens: totalUsage.outputTokens,
        hitRate,
        elapsedSec,
        startedAt: job.startedAtMs,
        finishedAt: job.finishedAt,
        ...runArtifacts(job),
      });

      // Build strictly <= RECEIPT_MAX_CHARS Unified Receipt
      job.receipt = buildExecutionReceipt({
        jobId,
        threadId: job.threadId,
        status: finalStatus,
        summary,
        filesChanged,
        diffStat,
        verification,
        blockers,
        escalation,
        ...runArtifacts(job),
        ...receiptQuota(getQuotaAdvisory(supportedEfforts, policy)),
        worktreePath: job.worktreePath,
        mode,
        maxChars: RECEIPT_MAX_CHARS,
      });

      // Persist updated job (kept while uncollected or pending worktree review)
      if (job.collected && job.worktreeStatus !== 'pending_review') {
        stateStore.removeActiveJob(job.conversationId, job.jobId);
      } else {
        persistJobState(job);
      }

      return job.receipt;
    })();

    return { rejected: false, job };
  }

  async function waitForJob(job, waitSec) {
    const boundedSec = Math.min(MAX_WAIT_SEC, Math.max(0, Number(waitSec) || 0));
    if (job.status !== 'running' || boundedSec === 0) {
      return job.status !== 'running';
    }
    let timer = null;
    try {
      const done = await Promise.race([
        job.promise.then(() => true),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(false), boundedSec * 1000);
          timer.unref?.();
        }),
      ]);
      return done || job.status !== 'running';
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
  }

  function buildHeartbeatResult(job) {
    const text = formatHeartbeat({
      jobId: job.jobId,
      scopeKey: job.scopeKey,
      status: job.status,
      phase: job.phase,
      liveActivity: job.liveActivity,
      elapsedSec: formatElapsedSec(job),
    });
    let structured;
    try {
      structured = JSON.parse(text);
    } catch {
      structured = {
        jobId: job.jobId,
        scopeKey: job.scopeKey,
        status: job.status,
        phase: job.phase,
        elapsedSec: formatElapsedSec(job),
      };
    }
    return makeToolResult(structured, { textOverride: text });
  }

  function finalizeCollectedJob(job) {
    job.collected = true;
    if (job.worktreeStatus === 'pending_review') {
      persistJobState(job);
    } else {
      stateStore.removeActiveJob(job.conversationId, job.jobId);
    }
    return makeToolResult(job.receipt);
  }

  // =========================================================================
  // 5 MODEL-SIDE STATIC TOOLS
  // =========================================================================

  const contractSchema = z
    .object({
      objective: z.string().optional(),
      targetFiles: z.array(z.string()).optional(),
      interfaceContract: z.string().optional(),
      nonGoals: z.array(z.string()).optional(),
      verifyCommand: z.string().optional(),
      replanIf: z.array(z.string()).optional(),
    })
    .optional();

  const effortSchema = z.string().trim().min(1).max(32).regex(/^[a-z0-9_-]+$/i).optional();

  const dispatchInputSchema = {
    scopeKey: z.string().min(1).describe('Semantic thread scope key (e.g. "backend-sync") for cache reuse.'),
    cwd: z.string().optional().describe('Target workspace directory inside workspacePaths.'),
    conversationId: z.string().optional().describe('Owning master conversation ID.'),
    contract: contractSchema.describe('Closed-world task contract.'),
    objective: z.string().optional().describe('Shorthand objective if not nested under contract.'),
    targetFiles: z.array(z.string()).optional().describe('Write allowlist file paths.'),
    interfaceContract: z.string().optional().describe('Frozen interface contract (paths + line ranges).'),
    nonGoals: z.array(z.string()).optional().describe('Forbidden scope / non-goals.'),
    verifyCommand: z.string().optional().describe('Offline verification command.'),
    replanIf: z.array(z.string()).optional().describe('Conditions requiring escalation back to Master.'),
    effort: effortSchema.describe('Requested reasoning effort when preferences are set to Auto.'),
    model: z.string().optional().describe('Explicit model override.'),
    isolated: z.boolean().optional().describe('Run inside an isolated git worktree.'),
    round: z.number().int().min(1).optional().describe('Task round number (2-round stop-loss).'),
  };

  // 1. codex_run (sync up to <=45s, auto-promotes to async heartbeat)
  mcpServer.registerTool(
    'codex_run',
    {
      title: 'Run Codex Worker',
      description:
        'Execute an offline Codex task and wait up to 45s. If still running at the deadline, auto-promotes to async and returns a compact heartbeat with jobId for codex_collect.',
      inputSchema: {
        ...dispatchInputSchema,
        waitSec: z.number().min(0).max(45).optional().describe('Max wait seconds (capped at 45).'),
      },
    },
    async (args) => {
      const started = await startJobExecution(args, { mode: 'execute' });
      if (started.rejected) {
        return makeToolResult(started.payload);
      }
      const { job } = started;
      const waitSec = args.waitSec ?? MAX_WAIT_SEC;
      const finished = await waitForJob(job, waitSec);
      if (!finished) {
        return buildHeartbeatResult(job);
      }
      return finalizeCollectedJob(job);
    },
  );

  // 2. codex_dispatch (non-blocking async dispatch)
  mcpServer.registerTool(
    'codex_dispatch',
    {
      title: 'Dispatch Codex Worker',
      description:
        'Start an offline Codex task in the background and return its job ID, thread ID, and worktree path without waiting for completion.',
      inputSchema: dispatchInputSchema,
    },
    async (args) => {
      const started = await startJobExecution(args, { mode: 'execute' });
      if (started.rejected) {
        return makeToolResult(started.payload);
      }
      const { job } = started;
      return makeToolResult({
        jobId: job.jobId,
        scopeKey: job.scopeKey,
        status: job.status,
        threadId: job.threadId,
        isolated: job.isolated,
        worktreePath: job.worktreePath,
        ...runArtifacts(job),
      });
    },
  );

  // 3. codex_collect (bounded wait <=45s; returns heartbeat or <=3500-char Receipt)
  mcpServer.registerTool(
    'codex_collect',
    {
      title: 'Collect Codex Result',
      description:
        'Wait up to 45s (default 45s) for a dispatched Codex job. Returns a <=240-char heartbeat if still running, or the <=3500-char Unified Execution Receipt once finished.',
      inputSchema: {
        jobId: z.string().min(1).describe('Job ID returned by codex_dispatch or codex_run.'),
        waitSec: z.number().min(0).max(45).optional().describe('Max wait seconds (default 45, max 45).'),
      },
    },
    async (args) => {
      const job = jobs.get(args.jobId);
      if (!job) {
        // Check persisted active-jobs fallback
        const persisted = stateStore.getActiveJobs().find((j) => j.jobId === args.jobId);
        if (persisted) {
          return makeToolResult({
            jobId: persisted.jobId,
            scopeKey: persisted.scopeKey,
            status: persisted.status,
            worktreePath: persisted.worktreePath || null,
            ...runArtifacts(persisted),
            ...receiptQuota(getQuotaAdvisory()),
            message: 'Job was created in a previous server process.',
          });
        }
        return makeToolResult(
          { error: `Unknown jobId: ${args.jobId}`, status: 'not_found' },
          { isError: true },
        );
      }

      const waitSec = args.waitSec ?? Math.min(45, MAX_WAIT_SEC);
      const finished = await waitForJob(job, waitSec);
      if (!finished) {
        return buildHeartbeatResult(job);
      }
      return finalizeCollectedJob(job);
    },
  );

  // 4. codex_review (read-only sandbox)
  mcpServer.registerTool(
    'codex_review',
    {
      title: 'Codex Read-Only Review',
      description:
        'Run a strictly read-only offline Codex cross-review on a diff or target files.',
      inputSchema: {
        scopeKey: z.string().optional().describe('Review scope key (defaults to "code-review").'),
        cwd: z.string().optional().describe('Target workspace directory.'),
        conversationId: z.string().optional().describe('Owning master conversation ID.'),
        objective: z.string().optional().describe('Review objective.'),
        targetDiff: z.string().optional().describe('Unified diff text to review.'),
        targetFiles: z.array(z.string()).optional().describe('Files to inspect in read-only mode.'),
        criteria: z.union([z.string(), z.array(z.string())]).optional().describe('Review criteria.'),
        interfaceContract: z.string().optional().describe('Expected contract to verify against.'),
        effort: effortSchema.describe('Requested reasoning effort when preferences are set to Auto.'),
        model: z.string().optional().describe('Explicit model override.'),
        waitSec: z.number().min(0).max(45).optional().describe('Max wait seconds (capped at 45).'),
      },
    },
    async (args) => {
      const started = await startJobExecution(
        {
          ...args,
          scopeKey: args.scopeKey || 'code-review',
          isolated: false,
          sandbox: 'read-only',
        },
        { mode: 'review' },
      );
      if (started.rejected) {
        return makeToolResult(started.payload);
      }
      const { job } = started;
      const waitSec = args.waitSec ?? MAX_WAIT_SEC;
      const finished = await waitForJob(job, waitSec);
      if (!finished) {
        return buildHeartbeatResult(job);
      }
      return finalizeCollectedJob(job);
    },
  );

  // Shared control handler used by both `codex_manage` and `app_control`
  async function handleControlAction(args = {}) {
    const { action, jobId, scopeKey, cwd, worktreePath } = args;
    if (action === 'status') {
      const config = stateStore.getConfig();
      const policy = normalizeQuotaPolicy(config.quotaPolicy);
      const [modelsInfo, quota, agyQuota] = await Promise.all([
        refreshAvailableModels(),
        refreshQuota(),
        refreshAgyQuota(policy),
      ]);
      const selected = config.selectedModel || modelsInfo.defaultModel;
      const supportedEfforts = modelsInfo.available.find((model) => model.id === selected)?.supportedEfforts;
      const circuit = stateStore.getCircuitState();
      const agy = syncAgySubagentsState(dataDir, { stateStore });
      const activeJobs = getUnifiedActiveJobs(agy, { includePending: true }).map((j) => ({
        jobId: j.jobId,
        scopeKey: j.scopeKey,
        ...modelTelemetry(j),
        status: j.status,
        phase: j.phase,
        worktreePath: j.worktreePath || null,
        worktreeStatus: j.worktreeStatus || null,
        ...runArtifacts(j),
      }));
      return {
        ok: true,
        driver: driverManager.getActiveDriverName(),
        circuit,
        quota: computeQuotaAdvisory({ quota, circuit, supportedEfforts, policy, agyQuota }),
        runningCount: getRunningJobsCount(),
        maxConcurrency: LOCAL_CONCURRENCY,
        superagent: getActiveSuperagentInfo(dataDir),
        activeJobs,
        pendingWorktrees: worktreeManager.listPendingWorktrees().map((w) => ({
          jobId: w.jobId,
          scopeKey: w.scopeKey || w.jobId,
          worktreePath: w.worktreePath,
          ...runArtifacts(w),
        })),
        threadsCount: stateStore.getThreads().length,
      };
    }

    if (action === 'cancel' || action === 'cancel_job') {
      if (!jobId) return { ok: false, error: 'jobId is required for cancel.' };
      const job = jobs.get(jobId);
      if (!job) {
        stateStore.removeActiveJob(null, jobId);
        return { ok: true, canceled: true, jobId, note: 'Removed stale job record.' };
      }
      job.abortController.abort();
      if (job.threadId) {
        await driverManager.interruptTurn(job.threadId).catch(() => false);
      }
      job.status = 'canceled';
      job.phase = 'canceled';
      job.finishedAt = Date.now();
      job.collected = true;
      if (job.worktreeStatus !== 'pending_review') {
        stateStore.removeActiveJob(job.conversationId, job.jobId);
      } else {
        persistJobState(job);
      }
      return { ok: true, canceled: true, jobId };
    }

    if (action === 'merge_worktree') {
      const job = jobId ? jobs.get(jobId) : null;
      const pending = worktreeManager
        .listPendingWorktrees()
        .find((w) => (jobId && w.jobId === jobId) || (worktreePath && w.worktreePath === worktreePath));
      const targetWt = worktreePath || job?.worktreePath || pending?.worktreePath;
      const targetCwd = cwd || job?.cwd || pending?.cwd || pending?.repoRoot || process.cwd();
      const targetJobId = jobId || pending?.jobId || null;

      if (!targetWt) {
        return { ok: false, merged: false, error: 'No pending worktree found for merge.' };
      }

      const res = await worktreeManager.mergeWorktree(targetCwd, targetWt, targetJobId);
      if (res.merged) {
        if (job) {
          job.worktreeStatus = 'merged';
          job.worktreePath = null;
          stateStore.removeActiveJob(job.conversationId, job.jobId);
        } else if (targetJobId) {
          stateStore.removeActiveJob(null, targetJobId);
        }
      }
      return { ok: res.merged, ...res };
    }

    if (action === 'discard_worktree') {
      const job = jobId ? jobs.get(jobId) : null;
      const pending = worktreeManager
        .listPendingWorktrees()
        .find((w) => (jobId && w.jobId === jobId) || (worktreePath && w.worktreePath === worktreePath));
      const targetWt = worktreePath || job?.worktreePath || pending?.worktreePath;
      const targetCwd = cwd || job?.cwd || pending?.cwd || pending?.repoRoot || process.cwd();
      const targetJobId = jobId || pending?.jobId || null;

      if (!targetWt) {
        return { ok: false, discarded: false, error: 'No worktree found to discard.' };
      }
      const res = await worktreeManager.discardWorktree(targetCwd, targetWt, targetJobId);
      if (job) {
        job.worktreeStatus = 'discarded';
        job.worktreePath = null;
        if (job.status !== 'running') {
          stateStore.removeActiveJob(job.conversationId, job.jobId);
        } else {
          persistJobState(job);
        }
      } else if (targetJobId) {
        stateStore.removeActiveJob(null, targetJobId);
      }
      return { ok: true, ...res };
    }

    if (action === 'reset_thread') {
      if (!scopeKey) return { ok: false, error: 'scopeKey is required for reset_thread.' };
      const removed = stateStore.resetThread(scopeKey);
      for (const k of [...scopeRounds.keys()]) {
        if (k === scopeKey || k.endsWith(`:${scopeKey}`)) {
          scopeRounds.delete(k);
        }
      }
      return { ok: true, reset: removed > 0, removed, scopeKey };
    }

    if (action === 'clear_cooldown') {
      const circuit = stateStore.clearCooldown();
      return { ok: true, circuit };
    }

    if (action === 'refresh_models') {
      const models = await refreshAvailableModels({ force: true });
      return { ok: true, models };
    }

    if (action === 'get_config') {
      const config = stateStore.getConfig();
      const policy = normalizeQuotaPolicy(config.quotaPolicy);
      const [modelsInfo, , agyQuota] = await Promise.all([
        refreshAvailableModels({ force: false }),
        refreshQuota(),
        refreshAgyQuota(policy),
      ]);
      const pinnedModel = config.selectedModel || null;
      const defaultModel = modelsInfo.defaultModel || null;
      const effectiveModel = pinnedModel || defaultModel || '';
      const supportedEfforts =
        modelsInfo.available.find((model) => model.id === effectiveModel)?.supportedEfforts ?? [];
      return {
        ok: true,
        dataDir: stateStore.dataDir,
        config: {
          selectedModel: pinnedModel,
          defaultEffort: config.defaultEffort || DEFAULT_EFFORT,
          quotaPolicy: policy,
          updatedAt: config.updatedAt || null,
        },
        models: {
          available: modelsInfo.available || [],
          selected: effectiveModel,
          pinned: pinnedModel,
          defaultModel,
          supportedEfforts,
        },
        quota: getQuotaAdvisory(supportedEfforts, policy, agyQuota),
      };
    }

    if (action === 'set_config') {
      const patch = {};
      if (args.selectedModel !== undefined) {
        const rawModel = typeof args.selectedModel === 'string' ? args.selectedModel.trim() : args.selectedModel;
        patch.selectedModel =
          !rawModel || /^(auto|default)$/i.test(String(rawModel)) ? null : String(rawModel);
      }
      const nextEffort = args.defaultEffort ?? args.effort;
      if (nextEffort !== undefined) {
        patch.defaultEffort = String(nextEffort).trim().toLowerCase();
      }
      if (args.quotaPolicy !== undefined && args.quotaPolicy && typeof args.quotaPolicy === 'object') {
        const qp = { ...args.quotaPolicy };
        if (typeof qp.codexFallbackModel === 'string' && /^(none|null|auto|default)$/i.test(qp.codexFallbackModel.trim())) {
          qp.codexFallbackModel = null;
        }
        patch.quotaPolicy = qp;
      }
      const updated = stateStore.updateConfig(patch);
      return {
        ok: true,
        dataDir: stateStore.dataDir,
        config: {
          selectedModel: updated.selectedModel ?? null,
          defaultEffort: updated.defaultEffort || DEFAULT_EFFORT,
          quotaPolicy: normalizeQuotaPolicy(updated.quotaPolicy),
          updatedAt: updated.updatedAt || null,
        },
      };
    }

    return { ok: false, error: `Unsupported control action: ${action}` };
  }

  // 5. codex_manage
  mcpServer.registerTool(
    'codex_manage',
    {
      title: 'Manage Codex Workers & Worktrees',
      description:
        'Inspect status, read/update global Codex & AGY quota configuration (get_config/set_config), cancel a running job, safely merge or discard an isolated worktree, reset a cached scopeKey thread, or clear 429 cooldown.',
      inputSchema: {
        action: z
          .enum([
            'status',
            'get_config',
            'set_config',
            'cancel',
            'merge_worktree',
            'discard_worktree',
            'reset_thread',
            'clear_cooldown',
          ])
          .describe('Management action to execute.'),
        jobId: z.string().optional().describe('Target jobId (for cancel / merge_worktree / discard_worktree).'),
        scopeKey: z.string().optional().describe('Target scopeKey or "*" (for reset_thread).'),
        cwd: z.string().optional().describe('Workspace path (optional override for worktree operations).'),
        worktreePath: z.string().optional().describe('Explicit worktree path.'),
        selectedModel: z
          .string()
          .nullable()
          .optional()
          .describe('For set_config: Codex model ID, or null/"auto" to follow Codex default.'),
        defaultEffort: effortSchema.describe('For set_config: default reasoning effort ("auto" or model effort tier).'),
        effort: effortSchema.describe('Alias for defaultEffort in set_config.'),
        quotaPolicy: z
          .object({
            codexLowQuotaPct: z.number().optional(),
            codexCriticalQuotaPct: z.number().optional(),
            codexFallbackModel: z.string().nullable().optional(),
            codexFallbackEffort: effortSchema,
            agyLowQuotaPct: z.number().optional(),
            agyFallbackSubagentModel: z.enum(['flash', 'flash_lite', 'pro', 'inherit']).optional(),
          })
          .optional()
          .describe('For set_config: partial low-quota routing policy update (unspecified fields preserved).'),
      },
    },
    async (args) => {
      const result = await handleControlAction(args);
      return makeToolResult(result, { isError: result.ok === false && !result.conflict });
    },
  );

  // =========================================================================
  // UI ENTRYPOINT TOOL (`codex_ui_open`)
  // =========================================================================

  mcpServer.registerTool(
    'codex_ui_open',
    {
      title: 'codex-orchestrator',
      description: 'Open or refresh the codex-orchestrator side-pane console.',
      inputSchema: {
        focus: z.string().optional().describe('Optional section to highlight.'),
      },
      _meta: {
        ui: {
          resourceUri: UI_RESOURCE_URI,
        },
        'com.google.antigravity/ui': {
          entrypoints: [{ type: 'aux_pane', title: 'codex-orchestrator' }],
        },
      },
    },
    async () => {
      const config = stateStore.getConfig();
      const circuit = stateStore.getCircuitState();
      const summary = {
        status: circuit.status || 'ready',
        driver: driverManager.getActiveDriverName(),
        selectedModel: config.selectedModel || null,
        effort: config.defaultEffort || DEFAULT_EFFORT,
        runningJobs: getRunningJobsCount(),
        pendingWorktrees: worktreeManager.listPendingWorktrees().length,
      };
      return makeToolResult(summary, {
        textOverride: `Codex console ready (${summary.status} · ${summary.driver} · ${summary.runningJobs} running).`,
      });
    },
  );

  // =========================================================================
  // 4 APP-ONLY HIDDEN TOOLS (`visibility: ["app"]`)
  // =========================================================================

  const APP_ONLY_META = {
    ui: {
      visibility: ['app'],
    },
  };

  // 7. app_get_state (single aggregated console query)
  mcpServer.registerTool(
    'app_get_state',
    {
      title: 'Get Codex Console State',
      description: 'App-only single aggregated state payload for the Codex side-pane console.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      const config = stateStore.getConfig();
      const policy = normalizeQuotaPolicy(config.quotaPolicy);
      const [driverStatus, authStatus, modelsInfo, quota, agyQuota] = await Promise.all([
        driverManager.getStatus().catch((err) => ({
          active: driverManager.getActiveDriverName(),
          status: 'unavailable',
          version: null,
          lastError: err?.message || 'Driver status unavailable',
        })),
        driverManager.getAuthStatus().catch(() => ({
          signedIn: false,
          mode: null,
          accountEmail: null,
        })),
        refreshAvailableModels({ force: false }),
        refreshQuota(),
        refreshAgyQuota(policy),
      ]);

      const pinnedModel = config.selectedModel || null;
      const defaultModel = modelsInfo.defaultModel || null;
      const selected = pinnedModel || defaultModel || '';
      const circuit = stateStore.getCircuitState();
      const agy = syncAgySubagentsState(dataDir, { stateStore });
      const activeJobs = getUnifiedActiveJobs(agy);
      const metrics = stateStore.readMetrics().filter(Boolean);
      const { localQuota, cache } = buildCacheAndLocalQuota(metrics.filter((m) => m.family !== 'agy'), sessionStartMs);

      const cooldownUntilMs =
        circuit.status === 'cooldown' && circuit.cooldownUntil
          ? typeof circuit.cooldownUntil === 'number'
            ? circuit.cooldownUntil
            : Date.parse(circuit.cooldownUntil) || null
          : null;

      let effectiveDriverStatus = driverStatus.status || 'ready';
      if (circuit.status === 'cooldown' && cooldownUntilMs && cooldownUntilMs > Date.now()) {
        effectiveDriverStatus = 'cooldown';
      } else if (circuit.status === 'error') {
        effectiveDriverStatus = 'error';
      }

      // Pending worktrees (only those not currently running)
      const runningJobIds = new Set(
        activeJobs.filter((j) => j.family === 'codex' && j.status === 'running').map((j) => j.jobId),
      );
      const pendingWorktrees = worktreeManager
        .listPendingWorktrees()
        .filter((w) => !runningJobIds.has(w.jobId))
        .map((w) => ({
          jobId: w.jobId,
          scopeKey: w.scopeKey || w.jobId,
          worktreePath: w.worktreePath,
          filesChanged: typeof w.filesChanged === 'number' ? w.filesChanged : null,
          insertions: w.insertions ?? null,
          deletions: w.deletions ?? null,
          ...runArtifacts(w),
        }));

      const threads = stateStore.getThreads().map((t) => ({
        key: t.key || null,
        scopeKey: t.scopeKey,
        conversationId: t.conversationId || null,
        turns: Number(t.turns) || 0,
        maxTurns: THREAD_MAX_TURNS,
        hitRate: t.cacheHitRate ?? t.hitRate ?? null,
        model: t.model || null,
      }));

      const recentRuns = metrics
        .slice(-8)
        .reverse()
        .map((m) => ({
          jobId: m.jobId || '',
          scopeKey: m.scopeKey || 'default',
          status: m.status || 'completed',
          ...modelTelemetry(m),
          elapsedSec: Number(m.elapsedSec) || 0,
          hitRate:
            m.hitRate != null
              ? Number(m.hitRate)
              : m.inputTokens > 0
                ? Math.min(1, Math.max(0, (Number(m.cachedInputTokens) || 0) / Number(m.inputTokens)))
                : null,
          finishedAt:
            typeof m.finishedAt === 'number'
              ? m.finishedAt
              : typeof m.timestamp === 'number'
                ? m.timestamp
                : Date.parse(m.isoTime || '') || Date.now(),
          ...runArtifacts(m),
        }));

      if (authStatus.signedIn) {
        lastAuthLoginHint = { pendingUrl: null, deviceCode: null };
      }

      const payload = {
        plugin: getPluginLifecycleMetadata({ pluginRoot, env }),
        auth: {
          signedIn: Boolean(authStatus.signedIn),
          mode: authStatus.mode || (authStatus.signedIn ? 'oauth' : null),
          accountEmail: authStatus.accountEmail || null,
          pendingUrl: lastAuthLoginHint.pendingUrl,
          deviceCode: lastAuthLoginHint.deviceCode,
        },
        driver: {
          active: driverStatus.active || driverManager.getActiveDriverName(),
          status: effectiveDriverStatus,
          version: driverStatus.version || null,
          cooldownUntil: cooldownUntilMs,
          lastError: circuit.lastError || driverStatus.lastError || null,
        },
        models: {
          available: modelsInfo.available || [],
          selected,
          pinned: pinnedModel,
          defaultModel,
          effort: config.defaultEffort || DEFAULT_EFFORT,
          supportedEfforts: modelsInfo.available.find((model) => model.id === selected)?.supportedEfforts ?? [],
        },
        quota: {
          source: quota.source,
          fiveHour: { ...quota.fiveHour, ...localQuota.fiveHour },
          weekly: { ...quota.weekly, ...localQuota.weekly },
          policy,
          ...(agyQuota ? { agy: agyQuota } : {}),
        },
        cache,
        superagent: getActiveSuperagentInfo(dataDir),
        activeJobs,
        pendingWorktrees,
        threads,
        recentRuns,
      };

      return makeToolResult(payload);
    },
  );

  // 8. app_set_preferences
  mcpServer.registerTool(
    'app_set_preferences',
    {
      title: 'Set Codex Preferences',
      description: 'App-only immediate persistence for the selected model, default effort, and quota policy.',
      inputSchema: {
        selectedModel: z.string().nullable().optional(),
        defaultEffort: effortSchema,
        effort: effortSchema,
        quotaPolicy: z.object({
          codexLowQuotaPct: z.number().optional(),
          codexCriticalQuotaPct: z.number().optional(),
          codexFallbackModel: z.string().nullable().optional(),
          codexFallbackEffort: effortSchema,
          agyLowQuotaPct: z.number().optional(),
          agyFallbackSubagentModel: z.enum(['flash', 'flash_lite', 'pro', 'inherit']).optional(),
        }).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const patch = {};
      if (args.selectedModel !== undefined) {
        patch.selectedModel = args.selectedModel || null;
      }
      const nextEffort = args.defaultEffort ?? args.effort;
      if (nextEffort !== undefined) {
        patch.defaultEffort = nextEffort;
      }
      if (args.quotaPolicy !== undefined) {
        patch.quotaPolicy = args.quotaPolicy;
      }
      const updated = stateStore.updateConfig(patch);
      return makeToolResult({ ok: true, config: updated });
    },
  );

  // 9. app_auth_login
  mcpServer.registerTool(
    'app_auth_login',
    {
      title: 'Sign in with ChatGPT',
      description: 'App-only trigger for official Codex CLI OAuth2 PKCE login.',
      inputSchema: {
        deviceCode: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const res = await driverManager.startLogin({
        deviceCode: Boolean(args?.deviceCode),
      });
      if (res.authUrl || res.deviceCode) {
        lastAuthLoginHint = {
          pendingUrl: res.authUrl || null,
          deviceCode: res.deviceCode || null,
        };
      }
      return makeToolResult(res);
    },
  );

  // 10. app_control
  mcpServer.registerTool(
    'app_control',
    {
      title: 'Codex Console Control',
      description: 'App-only console control actions (cancel_job, reset_thread, discard_worktree, clear_cooldown, refresh_models).',
      inputSchema: {
        action: z.enum([
          'cancel_job',
          'reset_thread',
          'discard_worktree',
          'clear_cooldown',
          'refresh_models',
        ]),
        jobId: z.string().optional(),
        scopeKey: z.string().optional(),
        worktreePath: z.string().optional(),
        cwd: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const result = await handleControlAction(args);
      return makeToolResult(result, { isError: result.ok === false });
    },
  );

  async function dispose() {
    for (const job of jobs.values()) {
      if (job.status === 'running') {
        job.abortController.abort();
      }
    }
    await driverManager.dispose().catch(() => {});
    await mcpServer.close().catch(() => {});
  }

  return {
    server: mcpServer,
    stateStore,
    driverManager,
    worktreeManager,
    jobs,
    dispose,
  };
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  try {
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  } catch {
    return false;
  }
}

if (isMainEntry()) {
  const dataDir = parseDataDirArg(process.argv);
  const bridge = createCodexBridgeServer({ dataDir, env: process.env });
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await bridge.dispose();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  bridge.server.connect(transport).catch((err) => {
    process.stderr.write(`[codex-bridge] Fatal stdio connect error: ${err?.stack || err}\n`);
    process.exit(1);
  });
}
