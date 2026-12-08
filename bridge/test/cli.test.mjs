import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { upsertAgySubagent } from '../agy-subagents.mjs';
import { applyConfigFlags, main, renderWatchSnapshot, resolveCliDataDir } from '../cli.mjs';
import { createStateStore, DEFAULT_QUOTA_POLICY } from '../state-store.mjs';

const CLI = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const DECORATIVE_EMOJI = /\p{Extended_Pictographic}/u;

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-orch-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runCli(args, env = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    env: { ...process.env, CODEX_TEST_OFFLINE: '1', ...env },
    encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(result.error);
  return result;
}

function captureIo({ tty = false, env = {} } = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdin.isTTY = stdout.isTTY = tty;
  stdin.isRaw = false;
  const rawModes = [];
  stdin.setRawMode = (value) => {
    stdin.isRaw = value;
    rawModes.push(value);
  };
  let output = '';
  let errors = '';
  stdout.on('data', (chunk) => { output += chunk; });
  stderr.on('data', (chunk) => { errors += chunk; });
  return { stdin, stdout, stderr, env, rawModes, output: () => output, errors: () => errors };
}

async function waitFor(condition) {
  const deadline = Date.now() + 1500;
  while (!condition()) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for the terminal frame');
    await delay(5);
  }
}

test('resolveCliDataDir prefers the explicit path, shared env, current install, then legacy install', (t) => {
  const home = tempDir(t);
  const env = { HOME: home, USERPROFILE: home };
  const current = path.join(home, '.gemini', 'antigravity', 'plugin_data', 'codex-orchestrator');
  const legacy = path.join(home, '.gemini', 'config', 'plugins-data', 'codex-orchestrator');
  assert.equal(resolveCliDataDir(undefined, env), current);
  fs.mkdirSync(legacy, { recursive: true });
  assert.equal(resolveCliDataDir(undefined, env), legacy);
  fs.mkdirSync(current, { recursive: true });
  assert.equal(resolveCliDataDir(undefined, env), current);
  env.PLUGIN_DATA = ' ./shared ';
  assert.equal(resolveCliDataDir(' ', env), path.resolve('shared'));
  assert.equal(resolveCliDataDir(' ./explicit ', env), path.resolve('explicit'));
});

test('applyConfigFlags patches the shared config atomically and uses state-store normalization', (t) => {
  const dir = tempDir(t);
  const store = createStateStore(dir);
  store.updateConfig({ selectedModel: 'old-model', quotaPolicy: { codexFallbackModel: 'old-fallback' }, idePreference: true });
  const result = applyConfigFlags(store, {
    model: 'auto', effort: ' XHIGH ', 'codex-low': '13.4', 'codex-crit': '80',
    codexFallbackModel: 'none', 'codex-fallback-effort': ' HIGH ', 'agy-low': -5, 'agy-fallback': 'flash_lite',
  });
  assert.equal(result.ok, true);
  assert.equal(result.dataDir, dir);
  assert.equal(result.config.selectedModel, null);
  assert.equal(result.config.defaultEffort, 'xhigh');
  assert.deepEqual(result.config.quotaPolicy, {
    codexLowQuotaPct: 13, codexCriticalQuotaPct: 13, codexFallbackModel: null,
    codexFallbackEffort: 'high', agyLowQuotaPct: 1, agyFallbackSubagentModel: 'flash_lite',
  });
  const configPath = path.join(dir, 'config.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')), result.config);
  assert.equal(result.config.idePreference, true);
  assert.ok(Date.parse(result.config.updatedAt));
  assert.throws(() => applyConfigFlags(store, { model: 'bad-partial-update', 'agy-fallback': 'unknown' }), /--agy-fallback/);
  assert.throws(() => applyConfigFlags(store, { 'codex-low': 'garbage' }), /--codex-low/);
  assert.deepEqual(store.getConfig(), result.config);
  assert.equal(applyConfigFlags(store, { model: 'prefixed/id' }).config.selectedModel, 'prefixed/id');
  assert.equal(applyConfigFlags(store, { model: '' }).config.selectedModel, null);
  assert.deepEqual(store.getConfig().quotaPolicy, result.config.quotaPolicy);
});

test('config subprocess reads and writes JSON and honors --data-dir over PLUGIN_DATA', (t) => {
  const dir = path.join(tempDir(t), 'plugin data');
  const env = { PLUGIN_DATA: dir };
  const initial = runCli(['config', '--get', '--json'], env);
  assert.equal(initial.status, 0, initial.stderr);
  assert.deepEqual(JSON.parse(initial.stdout).quotaPolicy, DEFAULT_QUOTA_POLICY);
  assert.equal(fs.existsSync(dir), false);

  const updated = runCli([
    'config', `--data-dir=${dir}`, '--json', '--model=gpt-test', '--effort=ultra', '--codex-low=40',
    '--codex-crit=35', '--codex-fallback-model=gpt-fallback', '--codex-fallback-effort=medium', '--agy-low=30', '--agy-fallback=pro',
  ], { PLUGIN_DATA: path.join(dir, 'ignored') });
  assert.equal(updated.status, 0, updated.stderr);
  const config = JSON.parse(updated.stdout);
  assert.equal(config.selectedModel, 'gpt-test');
  assert.equal(config.defaultEffort, 'ultra');
  assert.deepEqual(config.quotaPolicy, {
    codexLowQuotaPct: 40, codexCriticalQuotaPct: 35, codexFallbackModel: 'gpt-fallback',
    codexFallbackEffort: 'medium', agyLowQuotaPct: 30, agyFallbackSubagentModel: 'pro',
  });
  assert.deepEqual(JSON.parse(runCli(['config', '--get', '--json'], env).stdout), config);
  assert.match(runCli(['config'], env).stdout, /Model: gpt-test/);
  const invalid = runCli(['config', '--effort=unknown'], env);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /--effort expects/);
  assert.deepEqual(createStateStore(dir).getConfig(), config);
});

const liveJob = {
  jobId: 'active-job', scopeKey: 'scope-active', status: 'running', phase: 'editing', model: 'gpt-test', effort: 'high',
  elapsedSec: 12, objective: 'Update the integration', liveUsage: { inputTokens: 200, cachedInputTokens: 150, outputTokens: 17 },
  reasoningLines: ['Discard earlier reasoning', 'Check behavior', 'Inspect the changes'],
  timeline: ['Discard earlier step', 'Step one', 'Step two', 'Step three', 'Step four', 'Step five'],
  messagePreview: 'Verification is underway',
};

test('renderWatchSnapshot formats quota, live details, pending worktrees, threads and reports', () => {
  const data = {
    dataDir: 'test-data', config: { selectedModel: null, defaultEffort: 'high' }, circuit: { status: 'cooldown' },
    codexQuota: { fiveHour: { remainingPercent: 75 }, weekly: { usedPercent: 100 } },
    agyQuota: { gemini: { fiveHourRemainingPct: 40, weeklyRemainingPct: 90 } },
    activeJobs: [{ ...liveJob, messagePreview: '\x1b[35mVerification\x1b[0m is underway \u{1f680}' }],
    pendingWorktrees: [{ scopeKey: 'scope-pending', worktreePath: 'path/to/pending' }],
    threads: [{ scopeKey: 'scope-thread', turns: 2, hitRate: 0.8 }],
    recentRuns: [{ scopeKey: 'scope-run', status: 'failed', elapsedSec: 69, hitRate: 0.24, reportPath: 'runs/failed.md' }],
  };
  const snapshot = renderWatchSnapshot(data);
  for (const expected of [
    'codex-orchestrator \u00b7 CLI Monitor', 'Auto (Codex Default)', 'Effort: high', 'Circuit: cooldown', 'QUOTA',
    '5h [########--] 75%', '7d [----------] 0%', 'AGY Gemini', '5h [####------] 40%', '7d [#########-] 90%',
    'Codex low<=25% crit<=10% -> none/high | AGY low<=25% -> flash', 'ACTIVE', 'scope-active',
    'gpt-test \u00b7 high', 'editing \u00b7 12s', 'Update the integration', 'In 200 \u00b7 75% cache \u00b7 Out 17',
    'THINKING:', 'Check behavior', 'Inspect the changes', 'STEPS:', 'Step one', 'Step five', 'OUTPUT: Verification is underway',
    'PENDING WORKTREES', 'scope-pending', 'path/to/pending', 'THREADS', 'scope-thread \u00b7 2 turns \u00b7 80% cache',
    'RECENT RUNS', '[CODEX] scope-run', 'failed \u00b7 1m 9s \u00b7 24% cache \u00b7 runs/failed.md',
  ]) assert.ok(snapshot.includes(expected), `Missing ${expected}`);
  assert.doesNotMatch(snapshot, /Discard earlier|\x1b|\[q\]/);
  assert.doesNotMatch(snapshot, DECORATIVE_EMOJI);
  const interactive = renderWatchSnapshot({ ...data, useColor: true, interactive: true });
  assert.match(interactive, /\x1b\[1mQUOTA\x1b\[22m/);
  assert.match(interactive, /\[q\] Quit  \[r\] Refresh quota  \[c\] Config/);
  assert.match(renderWatchSnapshot({}), /\(no active jobs\)/);
});

test('watch --once reads shared files, lists only uncollected and running jobs, and limits history', (t) => {
  const dir = tempDir(t);
  const store = createStateStore(dir);
  store.updateConfig({ selectedModel: 'gpt-test' });
  store.upsertActiveJob({ ...liveJob, model: 'gpt-6.2-sol', fallbackApplied: true });
  store.upsertActiveJob({ jobId: 'waiting-collection', scopeKey: 'waiting-collection', status: 'completed', collected: false });
  store.upsertActiveJob({ jobId: 'already-collected', scopeKey: 'already-collected', status: 'completed', collected: true });
  const conversationId = 'cli-master';
  store.setSession(conversationId, { enabled: true, superagentModel: 'gemini-4-neon-high', clientSurface: 'cli' });
  const agyPath = path.join(dir, 'agy-live.jsonl');
  fs.writeFileSync(agyPath, JSON.stringify({
    type: 'PLANNER_RESPONSE', status: 'RUNNING', model: 'gemini-4-hydrogen-tiered-high',
    tool_calls: [{ name: 'view_file', args: { Path: 'layout.css' } }],
  }) + '\n');
  const agyJob = upsertAgySubagent(dir, conversationId, {
    childConversationId: 'native-live', cleanRole: 'Layout check', logPath: agyPath, requestedModel: 'flash', status: 'running',
  });
  const worktrees = store.getWorktreesDir();
  const pendingPath = path.join(worktrees, 'needs-review');
  fs.mkdirSync(pendingPath);
  store.writeAtomicJson(path.join(worktrees, 'pending.meta.json'), { jobId: 'pending', scopeKey: 'scope-pending', worktreePath: pendingPath });
  store.writeAtomicJson(path.join(worktrees, 'active.meta.json'), { jobId: liveJob.jobId, scopeKey: 'still-running', worktreePath: pendingPath });
  const staleMeta = path.join(worktrees, 'stale.meta.json');
  store.writeAtomicJson(staleMeta, { jobId: 'stale', worktreePath: path.join(worktrees, 'missing') });
  for (let i = 0; i < 6; i += 1) {
    store.upsertThread({ scopeKey: `thread-${i}`, turns: i, cacheHitRate: 0.55, lastUsedAt: new Date(i * 1000).toISOString() });
  }
  for (let i = 0; i < 9; i += 1) {
    store.appendMetric({ scopeKey: `metric-${i}`, status: 'ok', elapsedSec: 18, inputTokens: 10, cachedInputTokens: 7 });
  }
  const reportPath = path.join(store.getRunsDir(), 'review.md');
  fs.writeFileSync(reportPath, '# Review\n');
  store.appendMetric({
    scopeKey: 'latest-run', status: 'completed', elapsedSec: 30, hitRate: 0.6, reportPath,
    model: 'gpt-6.2-sol', effort: 'xhigh', fallbackApplied: true,
  });
  const agyDonePath = path.join(dir, 'agy-done.jsonl');
  fs.writeFileSync(agyDonePath, '{"type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-krypton-high","content":"Reviewed."}\n');
  const agyDone = upsertAgySubagent(dir, conversationId, {
    childConversationId: 'native-done', cleanRole: 'Docs review', logPath: agyDonePath,
    requestedModel: 'flash_lite', status: 'running', fallbackApplied: true,
  });
  fs.writeFileSync(path.join(store.getRunsDir(), `${liveJob.jobId}.log`),
    '[2026-01-01T00:00:00Z] {"type":"rate_limits","rate_limits":{"primary":{"used_percent":18},"secondary":{"used_percent":4}}}\n');

  const once = runCli(['watch', '--once'], { PLUGIN_DATA: dir });
  assert.equal(once.status, 0, once.stderr);
  for (const expected of [
    liveJob.objective, 'Inspect the changes', 'Step five', liveJob.messagePreview, 'In 200 \u00b7 75% cache \u00b7 Out 17',
    'Superagent: Gemini 4 Neon', '[CODEX] scope-active · gpt-6.2-sol · high [FALLBACK]',
    '[AGY] Layout check · flash · Hydrogen', 'view_file layout.css',
    '[AGY] Docs review · flash-lite · Krypton [FALLBACK] · succeeded',
    '[CODEX] latest-run · sol 6.2 · xhigh [FALLBACK]',
    'waiting-collection', 'scope-pending', pendingPath, 'thread-5', 'metric-3', reportPath,
    '5h [########--] 82%', '7d [##########] 96%',
  ]) assert.ok(once.stdout.includes(expected), `Missing ${expected}`);
  assert.doesNotMatch(once.stdout, /already-collected|still-running|thread-0|metric-[012]|\[q\]|\x1b/);
  assert.ok(fs.existsSync(staleMeta), 'Watch leaves stale worktree metadata on disk');

  const json = runCli(['watch', '--once', '--json', '--no-quota', `--data-dir=${dir}`]);
  assert.equal(json.status, 0, json.stderr);
  const decoded = JSON.parse(json.stdout);
  assert.equal(decoded.config.selectedModel, 'gpt-test');
  assert.equal(decoded.superagent.displayName, 'Gemini 4 Neon');
  assert.deepEqual(decoded.activeJobs.map(({ jobId, family }) => [jobId, family]).sort(), [
    ['active-job', 'codex'], [agyJob.jobId, 'agy'], ['waiting-collection', 'codex'],
  ]);
  assert.equal(decoded.pendingWorktrees[0].worktreePath, pendingPath);
  assert.equal(decoded.recentRuns.length, 8);
  assert.equal(decoded.recentRuns[0].jobId, agyDone.jobId);
  assert.equal(decoded.recentRuns[0].family, 'agy');
  assert.equal(decoded.recentRuns[1].family, 'codex');
  assert.equal(decoded.recentRuns[1].reportPath, reportPath);
  assert.equal(decoded.codexQuota, null);
  assert.equal(decoded.agyQuota, null);
});

test('watch --once probes AGY only when enabled and parses the offline fixture', async (t) => {
  const dir = tempDir(t);
  const now = Date.parse('2025-01-01T00:00:00Z');
  const fixture = 'Gemini\t5h\t12.6%\t2025-01-01T00:05:00Z\r\nGemini\tWeekly\t91%\nClaude/GPT\t5h\t70%\n';
  const scenarios = [
    { flags: [], env: {}, quota: true },
    { flags: ['--no-quota'], env: {}, quota: false },
    { flags: [], env: { CODEX_DISABLE_AGY_USAGE: '1' }, quota: false },
  ];
  for (const { flags, env, quota } of scenarios) {
    const io = captureIo({ env: { ...env, PLUGIN_DATA: dir } });
    let probes = 0;
    const exitCode = await main(['watch', '--once', '--json', ...flags], {
      ...io, now: () => now, runAgyUsage: async () => { probes += 1; return fixture; },
    });
    assert.equal(exitCode, 0, io.errors());
    assert.equal(probes, Number(quota));
    assert.deepEqual(JSON.parse(io.output()).agyQuota, quota ? {
      source: 'agy-cli', pressure: 'low',
      gemini: { fiveHourRemainingPct: 13, fiveHourResetsInSec: 300, weeklyRemainingPct: 91, weeklyResetsInSec: null },
      claudeGpt: { fiveHourRemainingPct: 70, fiveHourResetsInSec: null, weeklyRemainingPct: null, weeklyResetsInSec: null },
    } : null);
  }
});

test('config TTY menu lists available Codex models and allows numeric or custom selection', async (t) => {
  const dir = tempDir(t);
  const io = captureIo({ tty: true, env: { TERM: 'dumb', CODEX_TEST_OFFLINE: '1', PLUGIN_DATA: dir } });
  const result = main(['config'], io);
  io.stdin.end('1\nmenu-model\n2\nmax\n3\n36\n19\nmenu-fallback\nlow\n28\ninherit\n0\n');
  assert.equal(await result, 0, io.errors());
  assert.match(io.output(), /Quota Policy/);
  assert.equal((io.output().match(/Saved\./g) ?? []).length, 3);
  const config = createStateStore(dir).getConfig();
  assert.equal(config.selectedModel, 'menu-model');
  assert.equal(config.defaultEffort, 'max');
  assert.deepEqual(config.quotaPolicy, {
    codexLowQuotaPct: 36, codexCriticalQuotaPct: 19, codexFallbackModel: 'menu-fallback',
    codexFallbackEffort: 'low', agyLowQuotaPct: 28, agyFallbackSubagentModel: 'inherit',
  });

  // Dynamic model listing + numeric selection for both main model and fallback model
  const dir2 = tempDir(t);
  const io2 = captureIo({ tty: true, env: { TERM: 'dumb', PLUGIN_DATA: dir2 } });
  const res2 = main(['config'], {
    ...io2,
    listModels: async () => ({
      defaultModel: 'gpt-6.2-sol',
      available: [
        { id: 'gpt-6.2-sol', isDefault: true, supportedEfforts: [{ id: 'medium' }, { id: 'high' }, { id: 'xhigh' }] },
        { id: 'gpt-6.1-terra', isDefault: false, supportedEfforts: [{ id: 'high' }, { id: 'xhigh' }] },
      ],
    }),
  });
  io2.stdin.end('1\n2\n3\n15\n10\n2\nxhigh\n20\nflash\n1\n0\n0\n');
  assert.equal(await res2, 0, io2.errors());
  const out2 = io2.output();
  assert.match(out2, /Available Codex models:/);
  assert.match(out2, /0\) Auto \(Codex Default\): gpt-6\.2-sol/);
  assert.match(out2, /1\) gpt-6\.2-sol \(medium\/high\/xhigh\) \[default\]/);
  assert.match(out2, /2\) gpt-6\.1-terra \(high\/xhigh\)/);
  assert.match(out2, /Available Codex fallback models:/);
  const cfg2 = createStateStore(dir2).getConfig();
  assert.equal(cfg2.selectedModel, null);
  assert.equal(cfg2.quotaPolicy.codexFallbackModel, 'gpt-6.1-terra');
});

test('interactive watch rereads state, refreshes quota on r and after 60 seconds, and returns from config', async (t) => {
  const dir = tempDir(t);
  const io = captureIo({ tty: true, env: { TERM: 'dumb', PLUGIN_DATA: dir } });
  let time = 1000;
  let probes = 0;
  const result = main(['watch', '--interval=5'], {
    ...io,
    now: () => time,
    listModels: async () => ({ available: [], defaultModel: null }),
    runAgyUsage: async () => `Gemini\t5h\t${++probes}%\n`,
  });
  try {
    await waitFor(() => io.output().includes('] 1%'));
    createStateStore(dir).updateConfig({ selectedModel: 'updated-elsewhere' });
    await waitFor(() => io.output().includes('updated-elsewhere'));
    assert.equal(probes, 1);
    io.stdin.write('r');
    await waitFor(() => io.output().includes('] 2%'));
    time += 59_999;
    await delay(15);
    assert.equal(probes, 2);
    time += 1;
    await waitFor(() => io.output().includes('] 3%'));

    io.stdin.write('c');
    await waitFor(() => io.output().includes('Select [0-3]: '));
    io.stdin.write('1\nchanged-in-watch\n0\n');
    await waitFor(() => io.output().includes('changed-in-watch \u00b7 Effort:'));
    assert.match(io.output(), /\[q\] Quit/);
    assert.doesNotMatch(io.output(), /\x1b/);
    io.stdin.write('q');
    assert.equal(await result, 0, io.errors());
    assert.deepEqual(io.rawModes, [true, false, true, false]);
  } finally {
    io.stdin.end();
    await result;
  }
});

test('watch restores the terminal and cancels the pending quota probe on Ctrl+C', async (t) => {
  const io = captureIo({ tty: true, env: { NODE_ENV: 'test', PLUGIN_DATA: tempDir(t) } });
  let probeSignal;
  const result = main(['watch'], {
    ...io,
    runAgyUsage: async (_env, { signal }) => {
      probeSignal = signal;
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    },
  });
  try {
    await waitFor(() => probeSignal);
    io.stdin.write('\x03');
    assert.equal(await result, 0, io.errors());
    assert.equal(probeSignal.aborted, true);
    assert.deepEqual(io.rawModes, [true, false]);
  } finally {
    io.stdin.end();
    await result;
  }
});

test('watch styling honors TTY, NO_COLOR and TERM, and help is available without state', async (t) => {
  for (const [tty, env, styled] of [
    [false, {}, false], [true, {}, true], [true, { NO_COLOR: '' }, false], [true, { TERM: 'dumb' }, false],
  ]) {
    const io = captureIo({ tty, env: { ...env, PLUGIN_DATA: tempDir(t) } });
    assert.equal(await main(['watch', '--once', '--no-quota'], io), 0);
    assert.equal(io.output().includes('\x1b'), styled);
    assert.doesNotMatch(io.output(), /\[q\]/);
  }
  for (const flag of ['help', '--help', '-h']) {
    const help = runCli([flag]);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /Usage: codex-orch/);
  }
});

test('CLI source uses a Node shebang and contains no decorative emoji or console logging', () => {
  const source = fs.readFileSync(CLI, 'utf8');
  assert.match(source, /^#!\/usr\/bin\/env node\r?\n/);
  assert.doesNotMatch(source, DECORATIVE_EMOJI);
  assert.doesNotMatch(source, /\bconsole\.log\s*\(/);
});
