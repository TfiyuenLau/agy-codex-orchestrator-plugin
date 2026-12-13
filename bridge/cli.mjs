#!/usr/bin/env node
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify, stripVTControlCharacters } from 'node:util';
import { parseAgyUsageWindows, resolveAgyCommand } from './agy-usage.mjs';
import { extractModelShortName, formatAgyModelBadge, getActiveSuperagentInfo, syncAgySubagentsState } from './agy-subagents.mjs';
import { buildCodexCatalogSummary, normalizeRoutingProfile, ROUTING_PROFILES } from '../packages/core/model-routing.mjs';
import { sortActiveJobs } from './hooks/common.mjs';
import { isWindows } from './platform.mjs';
import { createStateStore, sanitizeId } from './state-store.mjs';

const DOT = ' \u00b7 ';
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

export function applyConfigFlags(stateStore, { profile }) {
  if (profile !== undefined && !ROUTING_PROFILES.includes(profile)) {
    throw new Error('--profile expects balanced, quality, or saver.');
  }
  const config = profile === undefined ? stateStore.getConfig() : stateStore.updateConfig({ routingProfile: profile });
  return { ok: true, dataDir: stateStore.dataDir, config };
}

function oneLine(value, limit = Infinity) {
  const line = stripVTControlCharacters(String(value ?? ''))
    .replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}\u200d\ufe0e\ufe0f\u20e3]/gu, '')
    .replace(/[\p{Cc}\s]+/gu, ' ').trim();
  return line.length > limit ? `${line.slice(0, limit - 3)}...` : line;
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
    : (short ? extractModelShortName(resolved) : resolved) || 'model pending';
  return [model, job.effort, job.routingReason].map((value) => oneLine(value)).filter(Boolean).join(DOT);
}

export function renderWatchSnapshot({
  dataDir, config = {}, activeJobs = [], pendingWorktrees = [], threads = [], recentRuns = [],
  superagent, circuit, agyQuota, codexQuota, useColor = false, interactive = false,
}) {
  const heading = (text) => useColor ? `\x1b[1m${text}\x1b[22m` : text;
  const lines = [
    heading(`codex-orchestrator${DOT}CLI Monitor`),
    `Routing: ${normalizeRoutingProfile(config.routingProfile)}${DOT}Circuit: ${oneLine(circuit?.status) || 'ready'}`,
  ];
  if (superagent?.displayName) lines.push(`Superagent: ${oneLine(superagent.displayName)}`);
  if (dataDir) lines.push(oneLine(dataDir));
  lines.push('', heading('QUOTA'), ...quotaDisplay(codexQuota, agyQuota), '', heading('ACTIVE'));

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
    agyQuota: quota.read(),
  };
}

async function runAgyUsage(env, { signal }) {
  const { stdout } = await execFileAsync(resolveAgyCommand(env), ['usage'], { env, signal, windowsHide: true, timeout: 12_000, maxBuffer: 16_384 });
  return stdout;
}

function createAgyQuotaCache({ env, probe, now, signal, noQuota }) {
  const disabled = noQuota || env.CODEX_DISABLE_AGY_USAGE === '1' || env.CODEX_TEST_OFFLINE === '1';
  let fetchedAt = -Infinity;
  let inFlight;
  let text;
  return {
    refresh(force = false) {
      if (disabled || signal.aborted || inFlight || (!force && now() - fetchedAt < QUOTA_TTL_MS)) return;
      inFlight = Promise.resolve().then(() => {
        if (!signal.aborted) return probe(env, { signal });
      }).catch(() => null).then((output) => {
        if (output && !signal.aborted) text = output;
      }).finally(() => {
        fetchedAt = now();
        inFlight = undefined;
      });
      return inFlight;
    },
    read() {
      return parseAgyUsageWindows(text, now());
    },
  };
}

function printConfig(config, stdout, json, models) {
  if (json) {
    stdout.write(JSON.stringify({ ...config, ...(models ? { models } : {}) }, null, 2) + '\n');
    return;
  }
  stdout.write('Routing: ' + config.routingProfile + '\n');
  if (models) {
    stdout.write('Latest Sol: ' + (oneLine(models.latestSol) || 'unavailable') + '\n');
    stdout.write('Latest Astra: ' + (oneLine(models.latestAstra) || 'unavailable') + '\n');
    stdout.write('Available Codex models: ' + models.available.length + '\n');
  }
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
  let models;
  async function ask(prompt) {
    stdout.write(prompt);
    const { done, value } = await lines.next();
    return done ? null : value.trim();
  }
  try {
    while (!signal?.aborted) {
      const config = store.getConfig();
      stdout.write('\n');
      printConfig(config, stdout, false, models);
      stdout.write('\n  1) Routing profile\n  2) Discover Codex models\n  0) Back\n');
      const choice = await ask('Select [0-2]: ');
      if (choice === null || choice === '0') return;
      if (choice === '2') {
        const { available, defaultModel } = await probeCodexModels({ env, listModels });
        models = buildCodexCatalogSummary(available, defaultModel);
        continue;
      }
      if (choice !== '1') {
        stdout.write('Select a number from 0 to 2.\n');
        continue;
      }
      const profile = await ask('Routing profile (balanced/quality/saver) [Enter to keep]: ');
      if (profile === null || signal?.aborted) return;
      if (!profile) continue;
      try {
        applyConfigFlags(store, { profile });
        stdout.write('Saved.\n');
      } catch (error) {
        stdout.write(oneLine(error.message) + '\n');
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
  config  [--get] [--json] [--profile=<balanced|quality|saver>] [--models]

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
      options.profile = { type: 'string' };
      options.models = { type: 'boolean' };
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
    } else if (interactive && !flags.get && !flags.models && flags.profile === undefined) {
      await editConfig(store, io, { listModels: deps.listModels });
    } else {
      const { config } = applyConfigFlags(store, flags);
      let models;
      if (flags.models) {
        const { available, defaultModel } = await probeCodexModels({ env, listModels: deps.listModels });
        models = buildCodexCatalogSummary(available, defaultModel);
      }
      printConfig(config, stdout, flags.json, models);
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
