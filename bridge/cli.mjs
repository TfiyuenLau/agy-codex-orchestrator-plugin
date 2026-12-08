#!/usr/bin/env node
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify, stripVTControlCharacters } from 'node:util';
import { extractModelShortName, formatAgyModelBadge, getActiveSuperagentInfo, syncAgySubagentsState } from './agy-subagents.mjs';
import { sortActiveJobs } from './hooks/common.mjs';
import { isWindows } from './platform.mjs';
import { createStateStore, normalizeQuotaPolicy, sanitizeId } from './state-store.mjs';

const DOT = ' \u00b7 ';
const AUTO_MODEL = 'Auto (Codex Default)';
const EFFORTS = ['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const AGY_MODELS = ['flash', 'flash_lite', 'pro', 'inherit'];
const QUOTA_TTL_MS = 60_000;
const execFileAsync = promisify(execFile);

function homeDir(env) {
  return (isWindows ? env.USERPROFILE || env.HOME : env.HOME || env.USERPROFILE) || os.homedir();
}

export function resolveCliDataDir(explicitDir, env = process.env) {
  for (const candidate of [explicitDir, env.PLUGIN_DATA]) {
    if (typeof candidate === 'string' && candidate.trim()) return path.resolve(candidate.trim());
  }
  const gemini = path.join(homeDir(env), '.gemini');
  const primary = path.join(gemini, 'antigravity', 'plugin_data', 'codex-orchestrator');
  if (fs.statSync(primary, { throwIfNoEntry: false })?.isDirectory()) return primary;
  const legacy = path.join(gemini, 'config', 'plugins-data', 'codex-orchestrator');
  return fs.statSync(legacy, { throwIfNoEntry: false })?.isDirectory() ? legacy : primary;
}

function readModel(value, automatic) {
  return !value || value.toLowerCase() === automatic ? null : value;
}

function readChoice(value, flag, choices) {
  const choice = value.toLowerCase();
  if (!choices.includes(choice)) throw new Error(`--${flag} expects ${choices.join(', ')}.`);
  return choice;
}

function readPercent(value, flag) {
  if (!value || !Number.isFinite(Number(value))) throw new Error(`--${flag} expects a percentage.`);
  return Number(value);
}

const CONFIG_FLAGS = {
  model: { field: 'selectedModel', read: (value) => readModel(value, 'auto') },
  effort: { field: 'defaultEffort', read: (value, flag) => readChoice(value, flag, EFFORTS) },
  'codex-low': { field: 'codexLowQuotaPct', read: readPercent, quota: true, label: 'Codex low threshold (1-80)' },
  'codex-crit': { field: 'codexCriticalQuotaPct', read: readPercent, quota: true, label: 'Codex critical threshold (1-50)' },
  'codex-fallback-model': {
    field: 'codexFallbackModel', read: (value) => readModel(value, 'none'), quota: true, label: 'Codex fallback model (ID or none)',
  },
  'codex-fallback-effort': {
    field: 'codexFallbackEffort', quota: true, label: 'Codex fallback effort',
    read(value, flag) {
      if (!/^[a-z0-9_-]{1,32}$/i.test(value)) throw new Error(`--${flag} expects an effort ID.`);
      return value.toLowerCase();
    },
  },
  'agy-low': { field: 'agyLowQuotaPct', read: readPercent, quota: true, label: 'AGY low threshold (1-80)' },
  'agy-fallback': {
    field: 'agyFallbackSubagentModel', quota: true, label: `AGY fallback (${AGY_MODELS.join('/')})`,
    read: (value, flag) => readChoice(value, flag, AGY_MODELS),
  },
};

export function applyConfigFlags(stateStore, flags) {
  const patch = {};
  for (const [flag, { field, read, quota }] of Object.entries(CONFIG_FLAGS)) {
    const camelCase = flag.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    const value = flags[flag] ?? flags[camelCase] ?? flags[field];
    if (value === undefined) continue;
    const target = quota ? (patch.quotaPolicy ??= {}) : patch;
    target[field] = read(String(value).trim(), flag);
  }
  const config = Object.keys(patch).length ? stateStore.updateConfig(patch) : stateStore.getConfig();
  return { ok: true, dataDir: stateStore.dataDir, config };
}

function oneLine(value, limit = Infinity) {
  const line = stripVTControlCharacters(String(value ?? ''))
    .replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}\u200d\ufe0e\ufe0f\u20e3]/gu, '')
    .replace(/[\p{Cc}\s]+/gu, ' ').trim();
  return line.length > limit ? `${line.slice(0, limit - 3)}...` : line;
}

function quotaPolicyLine(policy) {
  return `Codex low<=${policy.codexLowQuotaPct}% crit<=${policy.codexCriticalQuotaPct}% -> ${oneLine(policy.codexFallbackModel) || 'none'}/${oneLine(policy.codexFallbackEffort)} | AGY low<=${policy.agyLowQuotaPct}% -> ${policy.agyFallbackSubagentModel}`;
}

function rateText(rate) {
  return Number.isFinite(rate) ? `${Math.round(Math.max(0, Math.min(1, rate)) * 100)}%` : 'n/a';
}

function formatDuration(seconds) {
  const value = Number(seconds);
  const elapsed = Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
  if (elapsed < 60) return `${elapsed}s`;
  return `${Math.floor(elapsed / 60)}m ${elapsed % 60}s`;
}

function bar(label, remaining) {
  if (!Number.isFinite(remaining)) return null;
  const percent = Math.round(Math.max(0, Math.min(100, remaining)));
  const filled = Math.round(percent / 10);
  return `${label} [${'#'.repeat(filled)}${'-'.repeat(10 - filled)}] ${percent}%`;
}

function remaining(window) {
  if (Number.isFinite(window?.remainingPercent)) return window.remainingPercent;
  const used = window?.usedPercent ?? window?.used_percent;
  return Number.isFinite(used) ? 100 - used : null;
}

function quotaDisplay(codexQuota, agyQuota) {
  const codex = [
    bar('5h', remaining(codexQuota?.fiveHour) ?? codexQuota?.fiveHourRemainingPct),
    bar('7d', remaining(codexQuota?.weekly) ?? codexQuota?.weeklyRemainingPct),
  ].filter(Boolean);
  const gemini = agyQuota?.gemini ?? agyQuota;
  const agy = [bar('5h', gemini?.fiveHourRemainingPct), bar('7d', gemini?.weeklyRemainingPct)].filter(Boolean);
  return [
    ...(codex.length ? [`  Codex       ${codex.join(DOT)}`] : []),
    ...(agy.length ? [`  AGY Gemini  ${agy.join(DOT)}`] : []),
  ];
}

function watchModel(job, { short = false } = {}) {
  const resolved = job.resolvedModel || job.model;
  const model = job.family === 'agy'
    ? formatAgyModelBadge(job.requestedModel, job.resolvedModel || (resolved !== job.requestedModel ? resolved : null)).text
    : (short ? extractModelShortName(resolved) : resolved) || AUTO_MODEL;
  const effort = job.effort || (job.family === 'agy' ? null : 'auto');
  return `${oneLine(model)}${effort ? DOT + oneLine(effort) : ''}${job.fallbackApplied ? ' [FALLBACK]' : ''}`;
}

export function renderWatchSnapshot({
  dataDir, config = {}, activeJobs = [], pendingWorktrees = [], threads = [], recentRuns = [],
  superagent, circuit, agyQuota, codexQuota, useColor = false, interactive = false,
}) {
  const heading = (text) => useColor ? `\x1b[1m${text}\x1b[22m` : text;
  const lines = [
    heading(`codex-orchestrator${DOT}CLI Monitor`),
    `${oneLine(config.selectedModel) || AUTO_MODEL}${DOT}Effort: ${oneLine(config.defaultEffort) || 'auto'}${DOT}Circuit: ${oneLine(circuit?.status) || 'ready'}`,
  ];
  if (superagent?.displayName) lines.push(`Superagent: ${oneLine(superagent.displayName)}`);
  if (dataDir) lines.push(oneLine(dataDir));
  lines.push('', heading('QUOTA'), ...quotaDisplay(codexQuota, agyQuota),
    `  ${quotaPolicyLine(normalizeQuotaPolicy(config.quotaPolicy))}`, '', heading('ACTIVE'));

  if (activeJobs.length === 0) lines.push('  (no active jobs)');
  for (const job of activeJobs) {
    const family = job.family === 'agy' ? 'AGY' : 'CODEX';
    lines.push(`  [${family}] ${oneLine(job.scopeKey || job.jobId)}${DOT}${watchModel(job)}`,
      `    ${oneLine(job.phase || job.status) || 'running'}${DOT}${formatDuration(job.elapsedSec)}`);
    if (job.objective) lines.push(`    ${oneLine(job.objective, 200)}`);
    if (job.liveUsage) {
      const { inputTokens = 0, cachedInputTokens = 0, outputTokens = 0 } = job.liveUsage;
      const hitRate = inputTokens > 0 ? cachedInputTokens / inputTokens : 0;
      lines.push(`    In ${oneLine(inputTokens)}${DOT}${rateText(hitRate)} cache${DOT}Out ${oneLine(outputTokens)}`);
    }
    const thinking = Array.isArray(job.reasoningLines) ? job.reasoningLines.filter(Boolean).slice(-2) : [];
    if (thinking.length) lines.push('    THINKING:', ...thinking.map((line) => `      ${oneLine(line, 140)}`));
    const steps = Array.isArray(job.timeline) ? job.timeline.filter(Boolean).slice(-5) : [];
    if (steps.length) lines.push('    STEPS:', ...steps.map((step) => `      ${oneLine(step, 140)}`));
    if (job.messagePreview) lines.push(`    OUTPUT: ${oneLine(job.messagePreview, 200)}`);
  }

  if (pendingWorktrees.length) {
    lines.push('', heading('PENDING WORKTREES'));
    for (const worktree of pendingWorktrees) {
      lines.push(`  ${oneLine(worktree.scopeKey || worktree.jobId)}${DOT}${oneLine(worktree.worktreePath)}`);
    }
  }
  lines.push('', heading('THREADS'));
  if (!threads.length) lines.push('  (none)');
  for (const thread of threads.slice(0, 5)) {
    lines.push(`  ${oneLine(thread.scopeKey || thread.key || thread.threadId)}${DOT}${oneLine(thread.turns ?? 0)} turns${DOT}${rateText(thread.cacheHitRate ?? thread.hitRate)} cache`);
  }
  lines.push('', heading('RECENT RUNS'));
  if (!recentRuns.length) lines.push('  (none)');
  for (const run of recentRuns.slice(0, 8)) {
    const family = run.family === 'agy' ? 'AGY' : 'CODEX';
    const hitRate = run.hitRate ?? (run.inputTokens > 0 ? (run.cachedInputTokens ?? 0) / run.inputTokens : null);
    const report = /\.md$/i.test(run.reportPath ?? '') ? `${DOT}${oneLine(run.reportPath)}` : '';
    lines.push(`  [${family}] ${oneLine(run.scopeKey || run.jobId || 'default')}${DOT}${watchModel(run, { short: true })}${DOT}${oneLine(run.status || 'completed')}${DOT}${formatDuration(run.elapsedSec)}${DOT}${rateText(hitRate)} cache${report}`);
  }
  if (interactive) lines.push('', '[q] Quit  [r] Refresh quota  [c] Config');
  return `${lines.join('\n')}\n`;
}

function readPendingWorktrees(dataDir, runningIds) {
  const dir = path.join(dataDir, 'worktrees');
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const worktrees = [];
  for (const entry of entries) {
    if (!entry.endsWith('.meta.json')) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(dir, entry), 'utf8'));
      if (meta?.worktreePath && !runningIds.has(meta.jobId) && fs.existsSync(meta.worktreePath)) worktrees.push(meta);
    } catch {
      // A worktree may be collected while the watch frame is being read.
    }
  }
  return worktrees.sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0));
}

function codexQuotaFrom(rates) {
  if (!rates || rates.source === 'local') return null;
  const fiveHour = rates.fiveHour ?? rates.five_hour ?? rates.primary;
  const weekly = rates.weekly ?? rates.sevenDay ?? rates.seven_day ?? rates.secondary;
  const fiveHourRemainingPct = remaining(fiveHour) ?? rates.fiveHourRemainingPct;
  const weeklyRemainingPct = remaining(weekly) ?? rates.weeklyRemainingPct;
  return Number.isFinite(fiveHourRemainingPct) || Number.isFinite(weeklyRemainingPct)
    ? { source: 'official', fiveHourRemainingPct: fiveHourRemainingPct ?? null, weeklyRemainingPct: weeklyRemainingPct ?? null }
    : null;
}

function readLoggedCodexQuota(dataDir, jobId) {
  if (!jobId) return null;
  const logPath = path.join(dataDir, 'runs', `${sanitizeId(jobId)}.log`);
  let fd;
  try {
    fd = fs.openSync(logPath, 'r');
    const size = fs.fstatSync(fd).size;
    const tail = Buffer.alloc(Math.min(size, 64 * 1024));
    const bytes = fs.readSync(fd, tail, 0, tail.length, size - tail.length);
    const lines = tail.toString('utf8', 0, bytes).split('\n');
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (!/rate_?limits/i.test(line)) continue;
      const prefixEnd = line.indexOf('] ');
      if (prefixEnd === -1) continue;
      try {
        const event = JSON.parse(line.slice(prefixEnd + 2));
        const payload = event?.params ?? event?.payload ?? event;
        const raw = payload?.rateLimits ?? payload?.rate_limits;
        const quota = codexQuotaFrom(raw ?? (event?.type === 'rate_limits' ? payload : null));
        if (quota) return quota;
      } catch {
        // The bounded tail can start or end inside a log record.
      }
    }
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EISDIR'].includes(error.code)) throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return null;
}

function readWatchSnapshot(store, quota, noQuota, now) {
  const { dataDir } = store;
  const config = store.getConfig();
  const nowMs = now();
  const agy = syncAgySubagentsState(dataDir, { stateStore: store, nowMs });
  const codexJobs = store.getActiveJobs().filter((job) => job && (job.status === 'running' || job.collected === false))
    .map((job) => ({ ...job, family: 'codex' }));
  const runningIds = new Set();
  for (const job of codexJobs) {
    if (job.status !== 'running') continue;
    runningIds.add(job.jobId);
    const startedAt = typeof job.startedAt === 'number' ? job.startedAt : Date.parse(job.startedAt);
    if (Number.isFinite(startedAt)) job.elapsedSec = Math.max(0, Math.round((nowMs - startedAt) / 1000));
  }
  const agyStarts = new Map(agy.allRecords.map((record) => [record.jobId, record.startedAtMs]));
  const activeJobs = sortActiveJobs([
    ...codexJobs,
    ...agy.activeJobs.map((job) => ({ ...job, startedAtMs: agyStarts.get(job.jobId) })),
  ], nowMs);
  const recentRuns = store.readMetrics().filter(Boolean).slice(-8).reverse()
    .map((run) => ({ ...run, family: run.family || 'codex' }));
  let codexQuota = null;
  if (!noQuota) {
    for (const job of [...codexJobs, ...recentRuns]) {
      if (job.family === 'agy') continue;
      codexQuota = codexQuotaFrom(job.codexQuota ?? job.rateLimits) ?? readLoggedCodexQuota(dataDir, job.jobId);
      if (codexQuota) break;
    }
  }
  return {
    dataDir, config, activeJobs, recentRuns, codexQuota, superagent: getActiveSuperagentInfo(dataDir),
    pendingWorktrees: readPendingWorktrees(dataDir, runningIds),
    threads: store.getThreads(),
    circuit: store.getCircuitState(),
    agyQuota: quota.read(config.quotaPolicy),
  };
}

async function runAgyUsage(env, { signal }) {
  const installDir = isWindows
    ? path.join(env.LOCALAPPDATA || path.join(homeDir(env), 'AppData', 'Local'), 'agy', 'bin')
    : path.join(homeDir(env), '.local', 'bin');
  const installed = path.join(installDir, isWindows ? 'agy.exe' : 'agy');
  const command = env.AGY_CLI_PATH?.trim() || (fs.existsSync(installed) ? installed : 'agy');
  const { stdout } = await execFileAsync(command, ['usage'], { env, signal, windowsHide: true, timeout: 12_000, maxBuffer: 16_384 });
  return stdout;
}

// The standalone CLI also runs in plugin installations without the MCP server's packages.
function parseStandaloneAgyUsage(text, policy, now) {
  const windows = { fiveHourRemainingPct: null, fiveHourResetsInSec: null, weeklyRemainingPct: null, weeklyResetsInSec: null };
  const gemini = { ...windows };
  const claudeGpt = { ...windows };
  let found = false;
  for (const line of text.split(/\r?\n/)) {
    const [group, label, percent, reset] = line.trim().split('\t').map((value) => value.trim());
    if (!/^\d+(?:\.\d+)?%$/.test(percent)) continue;
    const target = /gemini/i.test(group) ? gemini : /claude|gpt/i.test(group) ? claudeGpt : null;
    const period = /five\s*hour|5h/i.test(label) ? 'fiveHour' : /weekly|7d|week/i.test(label) ? 'weekly' : null;
    if (!target || !period) continue;
    target[`${period}RemainingPct`] = Math.min(100, Math.round(Number.parseFloat(percent)));
    const resetMs = Date.parse(reset);
    target[`${period}ResetsInSec`] = resetMs > 365 * 86400 * 1000
      ? Math.max(0, Math.round((resetMs - now) / 1000))
      : null;
    found = true;
  }
  if (!found) return null;
  const low = policy.agyLowQuotaPct;
  const min = Math.min(gemini.fiveHourRemainingPct ?? Infinity, gemini.weeklyRemainingPct ?? Infinity);
  const pressure = min <= Math.min(10, low) ? 'critical' : min <= low ? 'low' : 'normal';
  return { source: 'agy-cli', gemini, claudeGpt, pressure };
}

function createAgyQuotaCache({ env, probe, now, signal, noQuota }) {
  const disabled = noQuota || env.CODEX_DISABLE_AGY_USAGE === '1' || env.CODEX_TEST_OFFLINE === '1';
  let fetchedAt = -Infinity;
  let inFlight;
  let text;
  let parseUsage;
  return {
    refresh(force = false) {
      if (disabled || signal.aborted || inFlight || (!force && now() - fetchedAt < QUOTA_TTL_MS)) return;
      inFlight = Promise.resolve().then(() => {
        if (!signal.aborted) return probe(env, { signal });
      }).catch(() => null).then(async (output) => {
        if (!output || signal.aborted) return;
        if (!parseUsage) {
          try {
            ({ parseAgyUsageOutput: parseUsage } = await import('./server.mjs'));
          } catch (error) {
            if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
            parseUsage = parseStandaloneAgyUsage;
          }
          if (typeof parseUsage !== 'function') throw new Error('The bridge is missing its parseAgyUsageOutput export.');
        }
        text = output;
      }).finally(() => {
        fetchedAt = now();
        inFlight = undefined;
      });
      return inFlight;
    },
    read(policy) {
      return text ? parseUsage(text, policy, now()) : null;
    },
  };
}

function printConfig(config, stdout, json) {
  stdout.write(json ? `${JSON.stringify(config, null, 2)}\n` : [
    `Model: ${oneLine(config.selectedModel) || AUTO_MODEL}`,
    `Effort: ${oneLine(config.defaultEffort) || 'auto'}`,
    quotaPolicyLine(config.quotaPolicy), '',
  ].join('\n'));
}

function formatModelLine(model, idx, activeId, defaultId) {
  const tags = [];
  if (model.id === activeId) tags.push('current');
  if (model.id === defaultId || model.isDefault) tags.push('default');
  const tagStr = tags.length ? ` [${tags.join(', ')}]` : '';
  const efforts = Array.isArray(model.supportedEfforts) && model.supportedEfforts.length
    ? ` (${model.supportedEfforts.map((e) => e.id).join('/')})`
    : '';
  return `  ${idx}) ${model.id}${efforts}${tagStr}`;
}

async function probeCodexModels({ env = process.env, listModels = null } = {}) {
  if (typeof listModels === 'function') {
    try {
      const res = await listModels();
      return {
        available: Array.isArray(res?.available) ? res.available : [],
        defaultModel: res?.defaultModel ?? null,
      };
    } catch {
      return { available: [], defaultModel: null };
    }
  }
  if (env.CODEX_TEST_OFFLINE === '1') {
    return { available: [], defaultModel: null };
  }
  let driver;
  try {
    const { createAppServerDriver } = await import('./driver/app-server-driver.mjs');
    driver = createAppServerDriver({ env, requestTimeoutMs: 6000 });
    const res = await Promise.race([
      driver.listModels(),
      delay(6500).then(() => { throw new Error('Timed out probing Codex models'); }),
    ]);
    return {
      available: Array.isArray(res?.available) ? res.available : [],
      defaultModel: res?.defaultModel ?? null,
    };
  } catch {
    return { available: [], defaultModel: null };
  } finally {
    await driver?.dispose().catch(() => {});
  }
}

async function editConfig(store, { stdin, stdout, env }, { signal, onInterrupt, listModels } = {}) {
  const rl = createInterface({ input: stdin, output: stdout, terminal: env.TERM !== 'dumb', signal });
  rl.on('SIGINT', () => {
    onInterrupt?.();
    rl.close();
  });
  const lines = rl[Symbol.asyncIterator]();
  let cachedModelsPromise = null;
  const getModels = () => {
    if (!cachedModelsPromise) {
      cachedModelsPromise = probeCodexModels({ env, listModels });
    }
    return cachedModelsPromise;
  };
  // Preload dynamic Codex model list in background while user reads the menu
  if (typeof listModels === 'function' || env.CODEX_TEST_OFFLINE !== '1') {
    getModels();
  }
  async function ask(prompt) {
    stdout.write(prompt);
    const { done, value } = await lines.next();
    return done ? null : value.trim();
  }
  try {
    while (!signal?.aborted) {
      const config = store.getConfig();
      stdout.write('\n');
      printConfig(config, stdout, false);
      stdout.write('\n  1) Model\n  2) Effort\n  3) Quota Policy\n  0) Back\n');
      const choice = await ask('Select [0-3]: ');
      if (!choice || choice === '0' || choice.toLowerCase() === 'q') break;
      const flags = {};
      if (choice === '1') {
        const modelsInfo = await getModels();
        const available = modelsInfo.available;
        const autoLabel = modelsInfo.defaultModel ? `${AUTO_MODEL}: ${modelsInfo.defaultModel}` : AUTO_MODEL;
        if (available.length > 0) {
          stdout.write('\nAvailable Codex models:\n');
          stdout.write(`  0) ${autoLabel}${!config.selectedModel ? ' [current]' : ''}\n`);
          available.forEach((m, i) => {
            stdout.write(`${formatModelLine(m, i + 1, config.selectedModel, modelsInfo.defaultModel)}\n`);
          });
          const value = await ask(`Select [0-${available.length}] or enter model ID [Enter to keep]: `);
          if (value === null) break;
          if (value) {
            if (/^\d+$/.test(value)) {
              const num = Number.parseInt(value, 10);
              if (num === 0) flags.model = 'auto';
              else if (num >= 1 && num <= available.length) flags.model = available[num - 1].id;
              else throw new Error(`Model index ${num} out of range (0-${available.length}).`);
            } else {
              flags.model = value;
            }
          }
        } else {
          const value = await ask('Model ID or auto (Codex list unavailable) [Enter to keep]: ');
          if (value === null) break;
          if (value) flags.model = value;
        }
      } else if (choice === '2') {
        const modelsInfo = await getModels();
        const activeModelId = config.selectedModel || modelsInfo.defaultModel;
        const activeModelObj = modelsInfo.available.find((m) => m.id === activeModelId);
        const supported = activeModelObj?.supportedEfforts?.map((e) => e.id) || EFFORTS.slice(1);
        const effortChoices = ['auto', ...supported.filter((e) => e !== 'auto')];
        const value = await ask(`Effort (${effortChoices.join('/')}) [Enter to keep]: `);
        if (value === null) break;
        if (value) flags.effort = value;
      } else if (choice === '3') {
        const modelsInfo = await getModels();
        for (const [flag, { field, label, quota }] of Object.entries(CONFIG_FLAGS)) {
          if (!quota) continue;
          if (flag === 'codex-fallback-model' && modelsInfo.available.length > 0) {
            stdout.write('\nAvailable Codex fallback models:\n');
            stdout.write(`  0) none${!config.quotaPolicy[field] ? ' [current]' : ''}\n`);
            modelsInfo.available.forEach((m, i) => {
              stdout.write(`${formatModelLine(m, i + 1, config.quotaPolicy[field], modelsInfo.defaultModel)}\n`);
            });
            const value = await ask(`Fallback model [0-${modelsInfo.available.length}] or ID [${oneLine(config.quotaPolicy[field]) || 'none'}]: `);
            if (value === null) return;
            if (value) {
              if (/^\d+$/.test(value)) {
                const num = Number.parseInt(value, 10);
                if (num === 0) flags[flag] = 'none';
                else if (num >= 1 && num <= modelsInfo.available.length) flags[flag] = modelsInfo.available[num - 1].id;
                else {
                  stdout.write(`Fallback index ${num} out of range (0-${modelsInfo.available.length}).\n`);
                  continue;
                }
              } else {
                flags[flag] = value;
              }
            }
            continue;
          }
          const value = await ask(`${label} [${oneLine(config.quotaPolicy[field]) || 'none'}]: `);
          if (value === null) return;
          if (value) flags[flag] = value;
        }
      } else {
        stdout.write('Select a number from 0 to 3.\n');
        continue;
      }
      if (signal?.aborted) break;
      try {
        if (Object.keys(flags).length) {
          applyConfigFlags(store, flags);
          stdout.write('Saved.\n');
        }
      } catch (error) {
        stdout.write(`${oneLine(error.message)}\n`);
      }
    }
  } finally {
    rl.close();
  }
}

async function watch(store, flags, io, deps) {
  const { stdin, stdout, env, interactive, useColor } = io;
  const interval = Number(flags.interval ?? 1000);
  if (!Number.isInteger(interval) || interval < 1 || interval > 2_147_483_647) {
    throw new Error('--interval expects a positive number of milliseconds.');
  }
  const controller = new AbortController();
  const now = deps.now ?? Date.now;
  const quota = createAgyQuotaCache({ env, probe: deps.runAgyUsage ?? runAgyUsage, now, signal: controller.signal, noQuota: flags['no-quota'] });
  const snapshot = () => readWatchSnapshot(store, quota, flags['no-quota'], now);
  if (flags.once || !interactive) {
    await quota.refresh();
    const state = snapshot();
    stdout.write(flags.json ? `${JSON.stringify(state, null, 2)}\n` : renderWatchSnapshot({ ...state, useColor }));
    return;
  }

  const originalRaw = Boolean(stdin.isRaw);
  const screenStart = env.TERM === 'dumb' ? '' : '\x1b[H\x1b[2J';
  let menuOpen = false;
  let timer;
  let stop;
  const finished = new Promise((resolve, reject) => {
    stop = (error) => {
      if (controller.signal.aborted) return;
      controller.abort();
      if (error) reject(error);
      else resolve();
    };
  });
  const onExit = () => stop();
  function draw() {
    if (menuOpen || controller.signal.aborted) return;
    try {
      stdout.write(screenStart + renderWatchSnapshot({ ...snapshot(), useColor, interactive: true }));
    } catch (error) {
      stop(error);
    }
  }
  function tick(force = false) {
    if (menuOpen || controller.signal.aborted) return;
    draw();
    quota.refresh(force)?.then(draw, stop);
  }
  async function openMenu() {
    menuOpen = true;
    stdin.off('data', onKey);
    stdin.setRawMode?.(false);
    try {
      await editConfig(store, io, { signal: controller.signal, onInterrupt: onExit, listModels: deps.listModels });
    } finally {
      menuOpen = false;
      if (!controller.signal.aborted) {
        stdin.setRawMode?.(true);
        stdin.on('data', onKey);
        stdin.resume();
        tick();
      }
    }
  }
  function onKey(chunk) {
    const key = chunk.toString().toLowerCase();
    if (key === 'q' || key.includes('\x03')) onExit();
    else if (key === 'r') tick(true);
    else if (key === 'c') openMenu().catch(stop);
  }

  try {
    stdin.setRawMode?.(true);
    stdin.on('data', onKey);
    stdin.once('end', onExit);
    process.on('SIGINT', onExit);
    process.on('SIGTERM', onExit);
    stdin.resume();
    tick();
    timer = setInterval(tick, interval);
    await finished;
  } finally {
    clearInterval(timer);
    controller.abort();
    process.off('SIGINT', onExit);
    process.off('SIGTERM', onExit);
    stdin.off('data', onKey);
    stdin.off('end', onExit);
    stdin.setRawMode?.(originalRaw);
    stdin.pause();
  }
}

const HELP = `Usage: codex-orch <watch|config|help> [options]

  watch   [--once] [--json] [--interval=<ms>] [--no-quota]
  config  [--get] [--json] [--model=<id|auto>] [--effort=<${EFFORTS.join('|')}>]
          [--codex-low=<1-80>] [--codex-crit=<1-50>]
          [--codex-fallback-model=<id|none>] [--codex-fallback-effort=<effort>]
          [--agy-low=<1-80>] [--agy-fallback=<${AGY_MODELS.join('|')}>]

Both commands accept --data-dir=<path> and default to the shared plugin data directory.
`;

export async function main(argv = process.argv.slice(2), deps = {}) {
  const { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, env = process.env } = deps;
  const [command = 'help', ...args] = argv;
  try {
    if (['help', '--help', '-h'].includes(command) || args.includes('--help') || args.includes('-h')) {
      stdout.write(HELP);
      return 0;
    }
    if (command !== 'config' && command !== 'watch') throw new Error(`Unknown command: ${command}. See codex-orch help.`);
    const options = {
      'data-dir': { type: 'string' },
      json: { type: 'boolean' },
    };
    if (command === 'config') {
      options.get = { type: 'boolean' };
      for (const flag of Object.keys(CONFIG_FLAGS)) options[flag] = { type: 'string' };
    } else {
      options.once = { type: 'boolean' };
      options.interval = { type: 'string' };
      options['no-quota'] = { type: 'boolean' };
    }
    const { values: flags } = parseArgs({ args, options });
    const store = createStateStore(resolveCliDataDir(flags['data-dir'], env));
    const interactive = Boolean(stdin.isTTY && stdout.isTTY && !flags.json);
    const useColor = Boolean(stdout.isTTY && !('NO_COLOR' in env) && env.TERM !== 'dumb');
    const io = { stdin, stdout, env, interactive, useColor };
    if (command === 'watch') {
      await watch(store, flags, io, deps);
    } else if (interactive && !flags.get && !Object.keys(CONFIG_FLAGS).some((flag) => flag in flags)) {
      await editConfig(store, io, { listModels: deps.listModels });
    } else {
      printConfig(applyConfigFlags(store, flags).config, stdout, flags.json);
    }
    return 0;
  } catch (error) {
    stderr.write(`codex-orch: ${oneLine(error.message)}\n`);
    return 1;
  }
}

const entryPath = process.argv[1] && path.resolve(process.argv[1]);
const modulePath = fileURLToPath(import.meta.url);
if (entryPath && (isWindows ? entryPath.toLowerCase() === modulePath.toLowerCase() : entryPath === modulePath)) {
  process.exitCode = await main();
}
