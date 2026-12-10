import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  isWindows,
  resolveCodexCommand,
  spawnSafe,
  linkDir,
  toFileUri,
  normalizePathForCompare,
  isPathInsideWorkspace,
} from '../platform.mjs';
import { createStateStore, DEFAULT_QUOTA_POLICY, normalizeQuotaPolicy, writeAtomicJson } from '../state-store.mjs';
import { parseAgyUsageOutput } from '../server.mjs';
import {
  ANTI_DEFENSIVE_PREFIX,
  buildClosedWorldPrompt,
  buildNoOpNudgePrompt,
  parseBlocker,
  evaluateExecutionOutcome,
  shouldRotateThread,
  buildHandoffCard,
} from '../guard-policy.mjs';
import {
  createLogOffloader,
  formatHeartbeat,
  buildExecutionReceipt,
  buildReadableRunReport,
} from '../summarizer.mjs';

describe('platform.mjs', () => {
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-core-platform-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('toFileUri converts Windows, UNC, POSIX, and existing file:// paths cleanly', () => {
    assert.equal(toFileUri('D:\\Project\\codex\\runs\\job 1.log'), 'file:///D:/Project/codex/runs/job%201.log');
    assert.equal(toFileUri('C:/Users/Alice/test.diff'), 'file:///C:/Users/Alice/test.diff');
    assert.equal(toFileUri('/home/dev/work/a b.log'), 'file:///home/dev/work/a%20b.log');
    assert.equal(toFileUri('\\\\fileserver\\share\\dir\\a.txt'), 'file://fileserver/share/dir/a.txt');
    assert.equal(toFileUri('file:///D:/already/uri.log'), 'file:///D:/already/uri.log');
    assert.throws(() => toFileUri(''), TypeError);
  });

  it('isPathInsideWorkspace enforces strict workspace boundaries and blocks traversal', () => {
    const winWs = ['D:\\Project\\my-app'];
    assert.equal(isPathInsideWorkspace('D:\\Project\\my-app', winWs), true);
    assert.equal(isPathInsideWorkspace('D:\\Project\\my-app\\src\\index.mjs', winWs), true);
    assert.equal(isPathInsideWorkspace('d:/project/my-app/src/index.mjs', winWs), true);
    assert.equal(isPathInsideWorkspace('src/nested/file.js', winWs), true);

    // Traversal, sibling prefix spoofing, cross-drive, null bytes, cross-style
    assert.equal(isPathInsideWorkspace('D:\\Project\\my-app\\..\\secret.txt', winWs), false);
    assert.equal(isPathInsideWorkspace('..\\..\\etc\\passwd', winWs), false);
    assert.equal(isPathInsideWorkspace('D:\\Project\\my-app-evil\\file.js', winWs), false);
    assert.equal(isPathInsideWorkspace('C:\\Windows\\System32\\cmd.exe', winWs), false);
    assert.equal(isPathInsideWorkspace('D:\\Project\\my-app\\foo\0bar', winWs), false);
    assert.equal(isPathInsideWorkspace('/etc/passwd', winWs), false);

    // POSIX workspace tests
    const posixWs = ['/home/user/repo'];
    assert.equal(isPathInsideWorkspace('/home/user/repo/src/a.ts', posixWs), true);
    assert.equal(isPathInsideWorkspace('src/a.ts', posixWs), true);
    assert.equal(isPathInsideWorkspace('/home/user/repo/../other/a.ts', posixWs), false);
    assert.equal(isPathInsideWorkspace('/home/user/repo2/a.ts', posixWs), false);
    assert.equal(isPathInsideWorkspace('D:\\Project\\my-app', posixWs), false);
    assert.equal(isPathInsideWorkspace('/home/user/repo/a.ts', []), false);

    // Normalization sanity
    assert.equal(normalizePathForCompare('D:\\Foo\\Bar\\..\\Baz\\'), 'd:/foo/baz');
    assert.equal(normalizePathForCompare('/a/b/../c/'), '/a/c');
  });

  it('linkDir creates a working junction on Windows (or symlink on POSIX) and handles no-ops safely', () => {
    const targetDir = path.join(tmpDir, 'real_node_modules');
    const pkgDir = path.join(targetDir, 'demo-pkg');
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'index.js'), 'export const ok = 42;\n', 'utf8');

    const linkPath = path.join(tmpDir, 'worktree', 'node_modules');

    // Missing target -> safe no-op returning false
    assert.equal(linkDir(path.join(tmpDir, 'does-not-exist'), linkPath), false);

    // Valid target -> creates working link
    assert.equal(linkDir(targetDir, linkPath), true);
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true);
    assert.equal(
      fs.readFileSync(path.join(linkPath, 'demo-pkg', 'index.js'), 'utf8'),
      'export const ok = 42;\n',
    );

    // Existing link -> safe no-op returning false
    assert.equal(linkDir(targetDir, linkPath), false);

    // Unlink junction safely without touching targetDir
    fs.unlinkSync(linkPath);
    assert.equal(fs.existsSync(path.join(pkgDir, 'index.js')), true);
  });

  it('resolveCodexCommand and spawnSafe work cleanly without shell injection', async () => {
    const resolved = resolveCodexCommand(process.env);
    assert.equal(typeof resolved.command, 'string');
    assert.ok(resolved.command.length > 0);
    assert.ok(Array.isArray(resolved.baseArgs));
    assert.equal(typeof resolved.useShell, 'boolean');
    assert.equal(typeof isWindows, 'boolean');

    // Spawn node cleanly via spawnSafe
    const output = await new Promise((resolve, reject) => {
      const child = spawnSafe(process.execPath, ['-e', 'process.stdout.write("hello-safe")']);
      let out = '';
      child.stdout.on('data', (d) => { out += d.toString(); });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) resolve(out);
        else reject(new Error(`Unexpected exit code ${code}`));
      });
    });
    assert.equal(output, 'hello-safe');
  });
});

describe('state-store.mjs', () => {
  let tmpDir;
  let store;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-core-state-'));
    store = createStateStore(tmpDir);
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('ensureDirs and writeAtomicJson create directories and leave no temp files', () => {
    store.ensureDirs();
    for (const sub of ['sessions', 'active-jobs', 'runs', 'worktrees']) {
      assert.equal(fs.existsSync(path.join(tmpDir, sub)), true);
    }

    const file = path.join(tmpDir, 'atomic-test.json');
    writeAtomicJson(file, { a: 1, nested: { ok: true } });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { a: 1, nested: { ok: true } });

    // Overwrite atomically
    writeAtomicJson(file, { a: 2 });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { a: 2 });

    const strayTmps = fs.readdirSync(tmpDir).filter((f) => f.endsWith('.tmp'));
    assert.equal(strayTmps.length, 0);
  });

  it('persists config preferences cleanly', () => {
    const def = store.getConfig();
    assert.equal(def.selectedModel, null);
    assert.equal(typeof def.defaultEffort, 'string');
    assert.deepEqual(def.quotaPolicy, DEFAULT_QUOTA_POLICY);

    const updated = store.updateConfig({ selectedModel: 'gpt-6.2-sol', defaultEffort: 'high' });
    assert.equal(updated.selectedModel, 'gpt-6.2-sol');
    assert.equal(updated.defaultEffort, 'high');
    assert.ok(updated.updatedAt);

    const reloaded = store.getConfig();
    assert.equal(reloaded.selectedModel, 'gpt-6.2-sol');
    assert.equal(reloaded.defaultEffort, 'high');
  });

  it('normalizes quota thresholds and falls back to valid policy values', () => {
    assert.equal(DEFAULT_QUOTA_POLICY.codexFallbackEffort, 'high');
    assert.deepEqual(normalizeQuotaPolicy(), DEFAULT_QUOTA_POLICY);
    assert.deepEqual(normalizeQuotaPolicy({
      codexLowQuotaPct: 12.6,
      codexCriticalQuotaPct: 55,
      codexFallbackModel: ' gpt-6-luna ',
      codexFallbackEffort: ' Medium ',
      agyLowQuotaPct: -2,
      agyFallbackSubagentModel: 'pro',
    }), {
      codexLowQuotaPct: 13,
      codexCriticalQuotaPct: 13,
      codexFallbackModel: 'gpt-6-luna',
      codexFallbackEffort: 'medium',
      agyLowQuotaPct: 1,
      agyFallbackSubagentModel: 'pro',
    });
    assert.deepEqual(normalizeQuotaPolicy({
      codexLowQuotaPct: 100,
      codexCriticalQuotaPct: 100,
      codexFallbackModel: 7,
      codexFallbackEffort: 'invalid effort',
      agyLowQuotaPct: NaN,
      agyFallbackSubagentModel: 'unsupported',
    }, { agyLowQuotaPct: 30, agyFallbackSubagentModel: 'flash_lite' }), {
      ...DEFAULT_QUOTA_POLICY,
      codexLowQuotaPct: 80,
      codexCriticalQuotaPct: 50,
      agyLowQuotaPct: 30,
      agyFallbackSubagentModel: 'flash_lite',
    });
  });

  it('fills missing policy fields and preserves siblings across partial preference updates', () => {
    const policyDir = path.join(tmpDir, 'quota-policy');
    writeAtomicJson(path.join(policyDir, 'config.json'), {
      selectedModel: 'gpt-6.2-sol',
      quotaPolicy: { codexFallbackModel: 'gpt-6-luna', codexCriticalQuotaPct: 18 },
    });
    const policyStore = createStateStore(policyDir);
    assert.deepEqual(policyStore.getConfig().quotaPolicy, {
      ...DEFAULT_QUOTA_POLICY,
      codexFallbackModel: 'gpt-6-luna',
      codexCriticalQuotaPct: 18,
    });
    const updated = policyStore.updateConfig({
      quotaPolicy: { codexLowQuotaPct: 15, codexFallbackEffort: 'medium', agyFallbackSubagentModel: 'inherit' },
    });
    assert.deepEqual(updated.quotaPolicy, {
      ...DEFAULT_QUOTA_POLICY,
      codexLowQuotaPct: 15,
      codexCriticalQuotaPct: 15,
      codexFallbackModel: 'gpt-6-luna',
      codexFallbackEffort: 'medium',
      agyFallbackSubagentModel: 'inherit',
    });
    assert.equal(updated.selectedModel, 'gpt-6.2-sol');
    policyStore.updateConfig({ quotaPolicy: { codexFallbackModel: null } });
    assert.deepEqual(policyStore.getConfig().quotaPolicy, { ...updated.quotaPolicy, codexFallbackModel: null });
  });

  it('isolates sessions and active jobs per conversationId', () => {
    assert.equal(store.getSession('conv-a'), null);
    store.setSession('conv-a', { enabled: true, modelName: 'gemini-4-neon-high' });
    store.setSession('conv-b', { enabled: false });

    assert.equal(store.getSession('conv-a').enabled, true);
    assert.equal(store.getSession('conv-b').enabled, false);
    assert.equal(store.getSession('conv-subagent'), null);

    store.upsertActiveJob({ jobId: 'job-1', conversationId: 'conv-a', scopeKey: 'auth', status: 'running' });
    store.upsertActiveJob({ jobId: 'job-2', conversationId: 'conv-b', scopeKey: 'billing', status: 'running' });

    assert.equal(store.getActiveJobs('conv-a').length, 1);
    assert.equal(store.getActiveJobs('conv-a')[0].jobId, 'job-1');
    assert.equal(store.getActiveJobs('conv-b').length, 1);
    assert.equal(store.getActiveJobs('conv-b')[0].jobId, 'job-2');
    assert.equal(store.getActiveJobs('conv-c').length, 0);

    // Omitted conversationId aggregates all conversations
    assert.equal(store.getActiveJobs().length, 2);

    // Update existing job
    store.upsertActiveJob({ jobId: 'job-1', conversationId: 'conv-a', status: 'completed' });
    assert.equal(store.getActiveJobs('conv-a')[0].status, 'completed');

    // Remove job
    assert.equal(store.removeActiveJob('conv-a', 'job-1'), true);
    assert.equal(store.getActiveJobs('conv-a').length, 0);
    assert.equal(store.getActiveJobs('conv-b').length, 1);
    assert.equal(store.removeActiveJob('conv-b', 'job-2'), true);
    assert.equal(store.getActiveJobs().length, 0);
  });

  it('manages threads upsert, cacheHitRate computation, lookup, and reset', () => {
    const wsHash = store.hashWorkspace('D:\\Project\\demo');
    assert.equal(wsHash, store.hashWorkspace('d:/project/demo/'));

    const t1 = store.upsertThread({
      workspaceHash: wsHash,
      scopeKey: 'backend-auth',
      threadId: 'thr_01',
      model: 'gpt-6.2-sol',
      turns: 2,
      totalInputTokens: 10000,
      totalCachedInputTokens: 8200,
    });
    assert.equal(t1.cacheHitRate, 0.82);

    store.upsertThread({
      workspaceHash: wsHash,
      scopeKey: 'api-tests',
      threadId: 'thr_02',
      model: 'gpt-6.2-sol',
      turns: 1,
    });

    assert.equal(store.getThreads().length, 2);
    assert.equal(store.getThread(wsHash, 'backend-auth').threadId, 'thr_01');
    assert.equal(store.getThread(wsHash, 'missing'), null);

    assert.equal(store.resetThread('backend-auth'), 1);
    assert.equal(store.getThread(wsHash, 'backend-auth'), null);
    assert.equal(store.getThreads().length, 1);

    assert.equal(store.resetThread('*'), 1);
    assert.equal(store.getThreads().length, 0);
  });

  it('isolates threads per conversationId while preserving legacy 2-arg lookup and targeted key reset', () => {
    const wsHash = store.hashWorkspace('D:\\Project\\conv-isolation');
    const tA = store.upsertThread({
      workspaceHash: wsHash,
      conversationId: 'conv-alpha',
      scopeKey: 'backend-auth',
      threadId: 'thr_alpha',
      model: 'gpt-6.2-sol',
      turns: 1,
    });
    const tB = store.upsertThread({
      workspaceHash: wsHash,
      conversationId: 'conv-beta',
      scopeKey: 'backend-auth',
      threadId: 'thr_beta',
      model: 'gpt-6.2-sol',
      turns: 1,
    });

    assert.notEqual(tA.key, tB.key);
    assert.equal(store.getThread(wsHash, 'backend-auth', 'conv-alpha')?.threadId, 'thr_alpha');
    assert.equal(store.getThread(wsHash, 'backend-auth', 'conv-beta')?.threadId, 'thr_beta');
    assert.equal(store.getThread(wsHash, 'backend-auth', 'conv-gamma'), null);

    // Resetting by composite key only removes conv-alpha's thread
    assert.equal(store.resetThread(tA.key), 1);
    assert.equal(store.getThread(wsHash, 'backend-auth', 'conv-alpha'), null);
    assert.equal(store.getThread(wsHash, 'backend-auth', 'conv-beta')?.threadId, 'thr_beta');

    assert.equal(store.resetThread('*'), 1);
    assert.equal(store.getThreads().length, 0);
  });

  it('parses real agy usage TSV output into structured Gemini & Claude/GPT quota windows', () => {
    const nowMs = Date.parse('2026-12-04T10:00:00Z');
    const sample = [
      'Gemini Models\tWeekly Limit Remaining\t22%\t2026-12-09T03:08:15Z',
      'Gemini Models\tFive Hour Limit Remaining\t70%\t2026-12-04T12:08:40Z',
      'Claude and GPT models\tWeekly Limit Remaining\t80%\t2026-12-10T14:55:50Z',
      'Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z',
    ].join('\n');

    const parsed = parseAgyUsageOutput(sample, { ...DEFAULT_QUOTA_POLICY, agyLowQuotaPct: 25 }, nowMs);
    assert.equal(parsed.source, 'agy-cli');
    assert.equal(parsed.gemini.weeklyRemainingPct, 22);
    assert.equal(parsed.gemini.fiveHourRemainingPct, 70);
    assert.equal(parsed.gemini.fiveHourResetsInSec, 7720);
    assert.equal(parsed.claudeGpt.weeklyRemainingPct, 80);
    assert.equal(parsed.claudeGpt.fiveHourRemainingPct, 100);
    assert.equal(parsed.claudeGpt.fiveHourResetsInSec, null);
    assert.equal(parsed.pressure, 'low');

    const crit = parseAgyUsageOutput(
      'Gemini Models\tFive Hour Limit Remaining\t8%\t2026-12-04T12:00:00Z\n',
      { ...DEFAULT_QUOTA_POLICY, agyLowQuotaPct: 25 },
      nowMs,
    );
    assert.equal(crit.pressure, 'critical');
    assert.equal(parseAgyUsageOutput('unrecognized text'), null);
  });

  it('trips, auto-expires, and clears circuit cooldown state', () => {
    assert.equal(store.getCircuitState().status, 'ready');

    const tripped = store.tripCooldown(600, '429 rate limit');
    assert.equal(tripped.status, 'cooldown');
    assert.equal(tripped.lastError, '429 rate limit');
    assert.ok(Date.parse(tripped.cooldownUntil) > Date.now());
    assert.equal(store.getCircuitState().status, 'cooldown');

    const cleared = store.clearCooldown();
    assert.equal(cleared.status, 'ready');
    assert.equal(cleared.cooldownUntil, null);

    // Auto-expire when cooldownUntil is in the past
    writeAtomicJson(path.join(tmpDir, 'circuit-state.json'), {
      status: 'cooldown',
      cooldownUntil: new Date(Date.now() - 5000).toISOString(),
      lastError: 'expired-429',
      updatedAt: new Date(Date.now() - 10000).toISOString(),
    });
    const afterExpire = store.getCircuitState();
    assert.equal(afterExpire.status, 'ready');
    assert.equal(afterExpire.cooldownUntil, null);
  });

  it('appends and filters metrics.jsonl safely even with corrupted lines', () => {
    const now = Date.now();
    store.appendMetric({ jobId: 'm1', timestamp: now - 10_000, inputTokens: 1000, cachedInputTokens: 700 });
    store.appendMetric({ jobId: 'm2', timestamp: now - 1_000, inputTokens: 2000, cachedInputTokens: 1600 });

    // Inject a corrupted line to ensure resilience
    fs.appendFileSync(path.join(tmpDir, 'metrics.jsonl'), '{corrupted json line\n', 'utf8');

    const all = store.readMetrics();
    assert.equal(all.length, 2);

    const recentOnly = store.readMetrics({ sinceMs: now - 5_000 });
    assert.equal(recentOnly.length, 1);
    assert.equal(recentOnly[0].jobId, 'm2');
  });
});

describe('guard-policy.mjs', () => {
  it('ANTI_DEFENSIVE_PREFIX is byte-identical across calls with zero dynamic timestamps', () => {
    const a = ANTI_DEFENSIVE_PREFIX;
    const b = ANTI_DEFENSIVE_PREFIX;
    assert.equal(a, b);
    assert.ok(a.length > 100);
    // No ISO timestamps like 2026-...
    assert.equal(/\d{4}-\d{2}-\d{2}T/.test(a), false);

    const p1 = buildClosedWorldPrompt({
      contract: { objective: 'Add helper', targetFiles: ['src/a.mjs'], verifyCommand: 'npm test' },
      mode: 'execute',
    });
    const p2 = buildClosedWorldPrompt({
      contract: { objective: 'Add helper', targetFiles: ['src/a.mjs'], verifyCommand: 'npm test' },
      mode: 'execute',
    });
    assert.equal(p1, p2);
    assert.ok(p1.startsWith(ANTI_DEFENSIVE_PREFIX));

    const reviewPrompt = buildClosedWorldPrompt({
      contract: { objective: 'Audit diff', criteria: ['Security'], targetDiff: '+foo' },
      mode: 'review',
    });
    assert.ok(reviewPrompt.includes('read-only'));
    assert.ok(reviewPrompt.includes('+foo'));

    const nudge = buildNoOpNudgePrompt({ targetFiles: ['src/a.mjs'], verifyCommand: 'npm test' });
    assert.ok(nudge.includes('src/a.mjs'));
    assert.ok(nudge.includes('npm test'));
  });

  it('parseBlocker extracts structured BLOCKER lines and ignores placeholders', () => {
    assert.deepEqual(
      parseBlocker('Some logs\nBLOCKER: MISSING_DEP: package "pg" is not installed\nmore text'),
      { category: 'MISSING_DEP', reason: 'package "pg" is not installed' },
    );
    assert.equal(parseBlocker('BLOCKER: <CATEGORY>: <reason>'), null);
    assert.equal(parseBlocker('All good, tests passed.'), null);
    assert.equal(parseBlocker(''), null);
  });

  it('enforces 1 max no_op_refusal nudge and 2-round ESCALATE_TO_MASTER stop-loss', () => {
    // Blocker wins over 0 changed files
    const blocked = evaluateExecutionOutcome({
      changedFiles: [],
      assistantText: 'BLOCKER: NETWORK_REQUIRED: Cannot reach external registry',
      round: 1,
    });
    assert.equal(blocked.action, 'blocked');
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.blocker.category, 'NETWORK_REQUIRED');

    // First no-op -> nudge once
    const firstNoOp = evaluateExecutionOutcome({
      changedFiles: [],
      assistantText: 'Could you clarify requirements?',
      round: 1,
      alreadyNudged: false,
    });
    assert.equal(firstNoOp.action, 'nudge_no_op');
    assert.equal(firstNoOp.status, 'no_op_refusal');
    assert.equal(firstNoOp.escalation, null);

    // Second no-op -> fail + escalate
    const secondNoOp = evaluateExecutionOutcome({
      changedFiles: [],
      assistantText: 'Still unsure.',
      round: 1,
      alreadyNudged: true,
    });
    assert.equal(secondNoOp.action, 'fail_no_op');
    assert.equal(secondNoOp.status, 'no_op_refusal');
    assert.equal(secondNoOp.escalation, 'ESCALATE_TO_MASTER');

    // Failed verification round 1 of 2 -> retry_or_fail
    const failR1 = evaluateExecutionOutcome({
      changedFiles: ['src/a.mjs'],
      verifyResult: { passed: false, exitCode: 1 },
      round: 1,
      maxRounds: 2,
    });
    assert.equal(failR1.action, 'retry_or_fail');
    assert.equal(failR1.escalation, null);

    // Failed verification round 2 of 2 -> ESCALATE_TO_MASTER stop-loss
    const failR2 = evaluateExecutionOutcome({
      changedFiles: ['src/a.mjs'],
      verifyResult: { passed: false, exitCode: 1 },
      round: 2,
      maxRounds: 2,
    });
    assert.equal(failR2.action, 'escalate');
    assert.equal(failR2.escalation, 'ESCALATE_TO_MASTER');

    // Success case
    const ok = evaluateExecutionOutcome({
      changedFiles: ['src/a.mjs'],
      verifyResult: { passed: true, exitCode: 0 },
      round: 1,
      maxRounds: 2,
    });
    assert.equal(ok.action, 'succeed');
    assert.equal(ok.status, 'succeeded');
  });

  it('shouldRotateThread triggers at 6 turns, 30m idle, or model change and buildHandoffCard <= 10 lines', () => {
    const now = Date.now();
    const fresh = { turns: 3, model: 'gpt-6.2-sol', lastUsedAt: new Date(now - 5 * 60 * 1000).toISOString() };
    assert.deepEqual(shouldRotateThread(fresh, { maxTurns: 6, idleMs: 30 * 60 * 1000, targetModel: 'gpt-6.2-sol', nowMs: now }), {
      rotate: false,
      reason: null,
    });

    assert.deepEqual(
      shouldRotateThread({ ...fresh, turns: 6 }, { maxTurns: 6, idleMs: 30 * 60 * 1000, targetModel: 'gpt-6.2-sol', nowMs: now }),
      { rotate: true, reason: 'max_turns' },
    );

    assert.deepEqual(
      shouldRotateThread(
        { ...fresh, lastUsedAt: new Date(now - 31 * 60 * 1000).toISOString() },
        { maxTurns: 6, idleMs: 30 * 60 * 1000, targetModel: 'gpt-6.2-sol', nowMs: now },
      ),
      { rotate: true, reason: 'idle_timeout' },
    );

    assert.deepEqual(
      shouldRotateThread(fresh, { maxTurns: 6, idleMs: 30 * 60 * 1000, targetModel: 'gpt-5.4-codex', nowMs: now }),
      { rotate: true, reason: 'model_changed' },
    );

    const manyRuns = Array.from({ length: 15 }, (_, i) => ({
      status: 'succeeded',
      filesChanged: [`src/f${i}.mjs`],
      summary: `Implemented feature ${i}`,
    }));
    const card = buildHandoffCard(manyRuns);
    const lines = card.split('\n');
    assert.ok(lines.length > 1 && lines.length <= 10);
  });
});

describe('summarizer.mjs', () => {
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-core-sum-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('formatHeartbeat is always <= 240 chars and valid JSON even with huge fields', () => {
    const hb1 = formatHeartbeat({
      jobId: 'job_123',
      scopeKey: 'backend-sync',
      status: 'running',
      phase: 'verifying',
      liveActivity: 'Running npm test -- auth',
      elapsedSec: 24.4,
    });
    assert.ok(hb1.length <= 240);
    const parsed1 = JSON.parse(hb1);
    assert.equal(parsed1.jobId, 'job_123');
    assert.equal(parsed1.elapsedSec, 24);

    const hbHuge = formatHeartbeat({
      jobId: 'job_' + 'x'.repeat(300),
      scopeKey: 'scope_' + 'y'.repeat(300),
      status: 'running',
      phase: 'verifying_' + 'z'.repeat(100),
      liveActivity: 'Running command ' + 'a'.repeat(500),
      elapsedSec: 999,
    });
    assert.ok(hbHuge.length <= 240, `Expected <= 240 chars, got ${hbHuge.length}`);
    assert.doesNotThrow(() => JSON.parse(hbHuge));
  });

  it('buildExecutionReceipt is strictly <= 3500 chars even with 50KB diffs/logs/summary', () => {
    const huge50KB = 'L'.repeat(55_000);
    const manyFiles = Array.from({ length: 200 }, (_, i) => `src/deep/module/subdir/component-${i}.test.mjs`);

    const receipt = buildExecutionReceipt({
      jobId: 'job_huge_01',
      threadId: 'thr_huge_01',
      status: 'succeeded',
      summary: huge50KB,
      filesChanged: manyFiles,
      diffStat: huge50KB,
      verification: {
        command: 'npm test -- --reporter=verbose',
        passed: false,
        exitCode: 1,
        output: huge50KB,
      },
      blockers: [{ category: 'TEST_FAILURE', reason: huge50KB }],
      escalation: 'ESCALATE_TO_MASTER',
      logPath: path.join(tmpDir, 'runs', 'job_huge_01.log'),
      diffPath: path.join(tmpDir, 'runs', 'job_huge_01.diff'),
      worktreePath: path.join(tmpDir, 'worktrees', 'job_huge_01'),
    });

    const serialized = JSON.stringify(receipt);
    assert.ok(serialized.length <= 3500, `Receipt exceeded 3500 chars: ${serialized.length}`);
    assert.equal(receipt.truncated, true);
    assert.equal(receipt.filesChangedCount, 200);
    assert.equal(receipt.escalation, 'ESCALATE_TO_MASTER');
    assert.ok(receipt.logPath.endsWith('job_huge_01.log'));
  });

  it('preserves a 2000-character review summary and enforces the serialized receipt budget', () => {
    const summary = 'Review evidence. '.repeat(125).slice(0, 1999) + '.';
    const receipt = buildExecutionReceipt({ jobId: 'review-job', mode: 'review', summary });
    assert.equal(receipt.summary, summary);
    assert.ok(JSON.stringify(receipt).length <= 3500);
    assert.equal(buildExecutionReceipt({ summary }).summary.length, 900);

    const escaped = buildExecutionReceipt({ mode: 'review', summary: '\\'.repeat(2000) });
    assert.equal(escaped.summary.length, 1200);
    assert.ok(JSON.stringify(escaped).length <= 3500);

    const oversized = buildExecutionReceipt({
      mode: 'review', summary, jobId: 'x'.repeat(4000), logPath: 'x'.repeat(4000),
    });
    assert.ok(JSON.stringify(oversized).length <= 3500);
  });

  it('offloads raw artifacts and writes a Markdown report with a bounded, deduplicated timeline', () => {
    const runsDir = path.join(tmpDir, 'runs');
    const offloader = createLogOffloader(runsDir, 'job-offload-1');

    assert.ok(offloader.logUri.startsWith('file:///'));
    assert.ok(offloader.diffUri.startsWith('file:///'));
    assert.equal(fs.existsSync(offloader.logPath), true);

    offloader.appendEvent('started');
    const item = { type: 'commandExecution', command: 'node --test' };
    offloader.appendEvent({ type: 'item/started', params: { item } });
    offloader.appendEvent({ type: 'item/completed', params: { item } });
    offloader.appendEvent({ type: 'item/commandExecution/outputDelta', params: { delta: 'RAW DELTA' } });
    offloader.appendEvent({ type: 'item.completed', item: { type: 'file_change', changes: [{ path: 'src/a.js' }] } });
    offloader.appendEvent({ type: 'verify_result', passed: false, command: 'node --test' });
    offloader.appendEvent({ type: 'no_op_nudge' });
    offloader.appendEvent({ type: 'error', message: 'Test failure' });
    offloader.appendEvent({ type: 'error', message: 'Test failure' });
    assert.deepEqual(offloader.getTimeline(), [
      'Command: node --test',
      'Edited src/a.js',
      'Verification failed: node --test',
      'Retried after the initial turn made no changes',
      'Error: Test failure',
    ]);
    for (let i = 0; i < 90; i += 1) offloader.appendEvent({ type: 'commandExecution', command: `step-${i}` });
    assert.equal(offloader.getTimeline().length, 80);
    const bigDiff = 'diff --git a/a.js b/a.js\n' + '+line\n'.repeat(1000);
    offloader.writeDiff(bigDiff);
    offloader.writeReport(buildReadableRunReport({
      jobId: 'job-offload-1',
      status: 'failed',
      model: 'test-model',
      effort: 'ultra',
      elapsedSec: 8,
      usage: { inputTokens: 100, cachedInputTokens: 50, outputTokens: 10 },
      hitRate: 0.5,
      objective: 'Edit a file',
      summary: 'Updated the file.',
      filesChanged: ['src/a.js'],
      diffStat: 'src/a.js | 1 +',
      verification: { command: 'node --test', passed: false, exitCode: 1, output: 'bad output\n' + 'z'.repeat(3000) + 'HIDDEN TAIL' },
      timeline: offloader.getTimeline(),
      logPath: offloader.logPath,
      diffPath: offloader.diffPath,
    }));
    offloader.close();
    offloader.appendEvent('after-close-ignored');

    const logContent = fs.readFileSync(offloader.logPath, 'utf8');
    assert.ok(logContent.includes('started'));
    assert.ok(logContent.includes('RAW DELTA'));
    assert.equal(logContent.includes('after-close-ignored'), false);
    assert.equal(fs.readFileSync(offloader.diffPath, 'utf8'), bigDiff);
    assert.ok(offloader.reportUri.endsWith('/job-offload-1.md'));
    const report = fs.readFileSync(offloader.reportPath, 'utf8');
    for (const expected of ['| Effort | ultra |', '50.0%', 'Edit a file', 'src/a.js | 1 +', '**Failed** (exit 1)', 'bad output', '## Execution Timeline', 'job-offload-1.diff']) {
      assert.ok(report.includes(expected), expected);
    }
    assert.doesNotMatch(report, /RAW DELTA|HIDDEN TAIL/);
  });
});

describe('gateway snapshot permissions', () => {
  it('selects a fresh named app-server profile at thread and turn start and checks the acknowledgement', async () => {
    const { AppServerDriver } = await import('../driver/app-server-driver.mjs');
    const driver = new AppServerDriver({ env: { CODEX_GATEWAY_READ_ONLY: '1' } });
    driver.ensureInitialized = async () => {};
    const calls = [];
    let acknowledge = true;
    driver._sendRequest = async (method, params) => {
      calls.push({ method, params });
      return method === 'thread/start'
        ? { thread: { id: 'thread' }, activePermissionProfile: { id: acknowledge ? params.permissions : ':read-only' } }
        : { turn: { id: 'turn', status: 'completed' } };
    };
    const cwd = path.resolve(os.tmpdir(), 'review snapshot');
    await driver.runTurn({ cwd, threadId: 'other', prompt: 'test' });
    assert.deepEqual(calls.map(({ method }) => method), ['thread/start', 'turn/start']);
    const thread = calls[0].params;
    const turn = calls[1].params;
    assert.ok(thread.ephemeral);
    assert.equal(thread.sandbox, undefined);
    assert.equal(turn.sandboxPolicy, undefined);
    assert.equal(turn.permissions, thread.permissions);
    assert.equal(thread.config.default_permissions, thread.permissions);
    assert.deepEqual(thread.config.permissions[thread.permissions], { filesystem: { [cwd]: 'read' }, network: { enabled: false } });
    assert.equal(thread.config.sandbox_mode, undefined);
    acknowledge = false;
    await assert.rejects(driver.runTurn({ cwd, prompt: 'test' }), /did not activate/);
    assert.equal(calls.length, 3);
  });

  it('uses the restricted filesystem profile for fresh and resumed exec requests while preserving normal reviews', async () => {
    const { ExecJsonDriver } = await import('../driver/exec-json-driver.mjs');
    const cwd = path.resolve(os.tmpdir(), 'review snapshot');
    for (const env of [{ CODEX_GATEWAY_READ_ONLY: '1' }, {}]) {
      const driver = new ExecJsonDriver({ env });
      for (const threadId of [null, 'previous-thread']) {
        const args = driver._buildExecArgs({ cwd, threadId, sandbox: 'workspace-write', restrictedReadOnly: !env.CODEX_GATEWAY_READ_ONLY });
        assert.ok(args.includes('default_permissions="gateway-snapshot"'));
        assert.ok(args.includes('permissions.gateway-snapshot={filesystem={' + JSON.stringify(cwd) + '="read"},network={enabled=false}}'));
        assert.ok(args.includes('--strict-config'));
        assert.ok(args.includes('--ignore-user-config'));
        assert.ok(args.includes('--ephemeral'));
        assert.equal(args.includes('resume'), false);
        assert.equal(args.some((arg) => arg.startsWith('sandbox_mode=') || arg === '-s'), false);
      }
    }
    const normal = new ExecJsonDriver({ env: {} })._buildExecArgs({ cwd, sandbox: 'read-only' });
    assert.ok(normal.includes('sandbox_mode="read-only"'));
    assert.equal(normal.includes('--ignore-user-config'), false);
  });

  it('retains Claude/GPT telemetry when Gemini windows are absent', () => {
    const usage = parseAgyUsageOutput('Claude/GPT models\tWeekly Limit Remaining\t75%');
    assert.equal(usage.gemini, null);
    assert.equal(usage.claudeGpt.weeklyRemainingPct, 75);
    assert.equal(usage.pressure, 'unknown');
  });
});
