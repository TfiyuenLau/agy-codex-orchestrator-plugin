import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import {
  createCodexBridgeServer,
  getPluginLifecycleMetadata,
  UI_RESOURCE_URI,
  UI_MIME_TYPE,
} from '../server.mjs';
import { RateLimitError } from '../driver/interface.mjs';
import { upsertAgySubagent } from '../agy-subagents.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_PATH = path.resolve(__dirname, '..', 'server.mjs');

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
}

describe('MCP Server real Stdio transport & protocol audit', () => {
  let tmpDir;
  let dataDir;
  let client;
  let transport;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-mcp-stdio-'));
    dataDir = path.join(tmpDir, 'data');

    transport = new StdioClientTransport({
      command: process.execPath,
      args: [SERVER_PATH, `--data-dir=${dataDir}`],
      env: {
        ...process.env, PLUGIN_DATA: dataDir,
        CODEX_CLI_PATH: path.join(tmpDir, 'unavailable-codex'),
        CODEX_HOME: path.join(tmpDir, 'codex-config'),
        CODEX_DISABLE_AGY_USAGE: '1',
      },
      stderr: 'pipe',
    });

    client = new Client({ name: 'verifier-stdio-client', version: '1.0.0' });
    await client.connect(transport);
  });

  after(async () => {
    await client?.close().catch(() => {});
    await transport?.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('maintains pure JSON-RPC stdout and exposes exact 5 model tools + codex_ui_open + 4 app_* tools', async () => {
    assert.equal(client.getServerVersion()?.version, '1.5.0');
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();

    assert.deepEqual(names, [
      'app_auth_login',
      'app_control',
      'app_get_state',
      'app_set_preferences',
      'codex_collect',
      'codex_dispatch',
      'codex_manage',
      'codex_review',
      'codex_run',
      'codex_ui_open',
    ]);

    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const name of ['codex_collect', 'codex_run', 'codex_review']) {
      assert.equal(byName.get(name).inputSchema.properties.waitSec.maximum, 90);
    }

    // Verify codex_ui_open aux_pane entrypoint & ui://codex/console.html binding
    const uiOpen = byName.get('codex_ui_open');
    assert.equal(uiOpen._meta?.ui?.resourceUri, UI_RESOURCE_URI);
    assert.deepEqual(uiOpen._meta?.['com.google.antigravity/ui']?.entrypoints, [
      { type: 'aux_pane', title: 'codex-orchestrator' },
    ]);

    // Verify all 4 app_* tools declare visibility: ["app"]
    for (const appToolName of ['app_get_state', 'app_set_preferences', 'app_auth_login', 'app_control']) {
      const tool = byName.get(appToolName);
      assert.deepEqual(tool._meta?.ui?.visibility, ['app'], `${appToolName} must declare visibility: ["app"]`);
    }

    // Verify the 5 model tools are NOT hidden from model
    for (const modelToolName of ['codex_run', 'codex_dispatch', 'codex_collect', 'codex_review', 'codex_manage']) {
      const tool = byName.get(modelToolName);
      assert.equal(tool._meta?.ui?.visibility, undefined);
    }
  });

  it('serves ui://codex/console.html with text/html;profile=mcp-app, prefersBorder=false, and <200KB HTML', async () => {
    const res = await client.readResource({ uri: UI_RESOURCE_URI });
    assert.equal(res.contents.length, 1);
    const content = res.contents[0];
    assert.equal(content.uri, UI_RESOURCE_URI);
    assert.equal(content.mimeType, UI_MIME_TYPE);
    assert.equal(content._meta?.ui?.prefersBorder, false);
    assert.ok(typeof content.text === 'string' && content.text.trim().length > 50);
    assert.ok(Buffer.byteLength(content.text, 'utf8') < 200 * 1024, 'UI HTML must be under 200KB');
  });

  it('handles codex_ui_open({}), app_set_preferences, and app_get_state({}) over real Stdio', async () => {
    const openRes = await client.callTool({ name: 'codex_ui_open', arguments: {} });
    assert.equal(openRes.isError, undefined);
    assert.ok(openRes.structuredContent?.status);
    assert.ok(openRes.content?.[0]?.text?.includes('Codex console'));

    const prefRes = await client.callTool({
      name: 'app_set_preferences',
      arguments: { routingProfile: 'quality' },
    });
    assert.equal(prefRes.structuredContent?.ok, true);
    assert.equal(prefRes.structuredContent?.config?.routingProfile, 'quality');

    const stateRes = await client.callTool({ name: 'app_get_state', arguments: {} });
    const state = stateRes.structuredContent;
    assert.ok(state, 'Expected structuredContent from app_get_state');
    assert.deepEqual(state.routing, { profile: 'quality', profiles: ['balanced', 'quality', 'saver'] });
    assert.ok(Array.isArray(state.models.available));
    assert.ok(Object.hasOwn(state.models, 'latestSol'));
    assert.ok('auth' in state && 'driver' in state && 'quota' in state && 'cache' in state);
    assert.ok(Array.isArray(state.activeJobs));
    assert.ok(Array.isArray(state.pendingWorktrees));
    assert.ok(Array.isArray(state.threads));
    assert.ok(Array.isArray(state.recentRuns));
    assert.equal(state.quota.fiveHour.remainingPercent, null);
    assert.equal(state.quota.weekly.remainingPercent, null);
    assert.equal(state.cache.dailySparkline.length, 7);

    // Verify plugin lifecycle metadata slice
    assert.ok(state.plugin && typeof state.plugin === 'object', 'Expected state.plugin metadata');
    assert.equal(state.plugin.name, 'codex-orchestrator');
    assert.equal(typeof state.plugin.version, 'string');
    assert.ok(['copy', 'dev-link', 'repo'].includes(state.plugin.mode));
    assert.equal(typeof state.plugin.pluginRoot, 'string');
    assert.equal(typeof state.plugin.sourceDir, 'string');
    assert.equal(typeof state.plugin.updateAvailable, 'boolean');
    assert.ok(state.plugin.commands?.manage?.includes('scripts/manage.mjs'));
    assert.ok(state.plugin.commands?.update?.includes('update'));
    assert.ok(state.plugin.commands?.uninstall?.includes('uninstall'));
  });

  it('getPluginLifecycleMetadata detects copy updateAvailable (mtime & version) and dev-link mode cleanly', () => {
    const metaTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-plugin-meta-'));
    try {
      const srcDir = path.join(metaTmp, 'src-repo');
      const copyDir = path.join(metaTmp, 'installed-copy');
      const pluginsJson = path.join(metaTmp, 'plugins.json');
      fs.mkdirSync(srcDir, { recursive: true });
      fs.mkdirSync(copyDir, { recursive: true });

      fs.writeFileSync(path.join(srcDir, 'plugin.json'), JSON.stringify({ name: 'codex-orchestrator', version: '1.0.0' }));
      fs.writeFileSync(path.join(copyDir, 'plugin.json'), JSON.stringify({ name: 'codex-orchestrator', version: '1.0.0' }));

      // 1. Copy mode up-to-date (installedAt in the future relative to file mtime)
      fs.writeFileSync(
        path.join(copyDir, '.install-meta.json'),
        JSON.stringify({
          name: 'codex-orchestrator',
          version: '1.0.0',
          mode: 'copy',
          sourceDir: srcDir,
          installedAt: new Date(Date.now() + 60_000).toISOString(),
        }),
      );
      const upToDate = getPluginLifecycleMetadata({ pluginRoot: copyDir, env: { CODEX_PLUGINS_JSON: pluginsJson } });
      assert.equal(upToDate.mode, 'copy');
      assert.equal(upToDate.updateAvailable, false);

      // 2. Copy mode with older installedAt -> mtime triggers updateAvailable: true
      fs.writeFileSync(
        path.join(copyDir, '.install-meta.json'),
        JSON.stringify({
          name: 'codex-orchestrator',
          version: '1.0.0',
          mode: 'copy',
          sourceDir: srcDir,
          installedAt: new Date(Date.now() - 60_000).toISOString(),
        }),
      );
      const staleMtime = getPluginLifecycleMetadata({ pluginRoot: copyDir, env: { CODEX_PLUGINS_JSON: pluginsJson } });
      assert.equal(staleMtime.updateAvailable, true);

      // 3. Copy mode with version bump -> updateAvailable: true even with future installedAt
      fs.writeFileSync(path.join(srcDir, 'plugin.json'), JSON.stringify({ name: 'codex-orchestrator', version: '1.4.0' }));
      fs.writeFileSync(
        path.join(copyDir, '.install-meta.json'),
        JSON.stringify({
          name: 'codex-orchestrator',
          version: '1.0.0',
          mode: 'copy',
          sourceDir: srcDir,
          installedAt: new Date(Date.now() + 60_000).toISOString(),
        }),
      );
      const versionBump = getPluginLifecycleMetadata({ pluginRoot: copyDir, env: { CODEX_PLUGINS_JSON: pluginsJson } });
      assert.equal(versionBump.updateAvailable, true);

      // 4. Dev-link mode detected via CODEX_PLUGINS_JSON
      fs.writeFileSync(
        pluginsJson,
        JSON.stringify({ entries: [{ path: metaTmp, include_only: ['src-repo'] }] }),
      );
      const devLink = getPluginLifecycleMetadata({ pluginRoot: srcDir, env: { CODEX_PLUGINS_JSON: pluginsJson } });
      assert.equal(devLink.mode, 'dev-link');
      assert.equal(devLink.updateAvailable, false);
    } finally {
      fs.rmSync(metaTmp, { recursive: true, force: true });
    }
  });
});

describe('MCP Server end-to-end orchestration (mocked driver + real git worktree)', () => {
  let tmpDir;
  let dataDir;
  let repoDir;
  let bridge;
  let client;
  let turnBehavior;
  let usedQuota;
  let onlyAstra = false;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-mcp-e2e-'));
    dataDir = path.join(tmpDir, 'data');
    repoDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });

    git(['init'], repoDir);
    git(['config', 'user.name', 'Test'], repoDir);
    git(['config', 'user.email', 'test@example.com'], repoDir);
    git(['config', 'core.autocrlf', 'false'], repoDir);
    fs.writeFileSync(path.join(repoDir, 'math.mjs'), 'export const add = (a, b) => a + b;\n', 'utf8');
    fs.writeFileSync(
      path.join(repoDir, 'check.mjs'),
      "import * as m from './math.mjs'; if (typeof m.mul !== 'function' || m.mul(3, 4) !== 12) process.exit(1);\n",
      'utf8',
    );
    git(['add', '.'], repoDir);
    const tree = git(['write-tree'], repoDir).trim();
    const initialHead = git(['-c', 'commit.gpgsign=false', 'commit-tree', tree, '-m', 'init'], repoDir).trim();
    git(['update-ref', 'HEAD', initialHead], repoDir);

    turnBehavior = async () => ({
      threadId: 'thr_default',
      assistantText: 'ok',
      usage: { inputTokens: 1000, cachedInputTokens: 800, outputTokens: 100 },
      rateLimits: null,
      eventsCount: 3,
      interrupted: false,
      driverUsed: 'app-server',
    });

    usedQuota = 25;
    const supportedEfforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']
      .map((id) => ({ id, label: id, description: '' }));
    const mockDriver = {
      getActiveDriverName: () => 'app-server',
      getStatus: async () => ({ active: 'app-server', status: 'ready', version: '0.173.0', lastError: null }),
      getAuthStatus: async () => ({ signedIn: true, mode: 'chatgpt', accountEmail: 'dev@example.com' }),
      startLogin: async () => ({ started: false, alreadySignedIn: true, authUrl: null, deviceCode: null, message: 'Signed in' }),
      listModels: async () => ({
        available: [
          {
            id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', isDefault: false,
            defaultReasoningEffort: 'high', supportedEfforts,
          },
          { id: 'gpt-6.1-sol', supportedEfforts },
          { id: 'gpt-6.3-astra', isDefault: true, supportedEfforts },
          { id: 'gpt-6.2-astra', supportedEfforts: supportedEfforts.slice(2) },
          {
            id: 'gpt-6-luna', label: 'GPT-6 Luna', isDefault: false,
            defaultReasoningEffort: 'medium', supportedEfforts: supportedEfforts.slice(0, 1),
          },
        ].filter(({ id }) => !onlyAstra || id.endsWith('-astra')),
        defaultModel: 'gpt-6.3-astra',
      }),
      getRateLimits: async () => ({
        source: 'official',
        fiveHour: { usedPercent: usedQuota, resetsInSec: 3600 },
        weekly: { usedPercent: 10, resetsInSec: 86400 },
      }),
      runTurn: async (params) => turnBehavior(params),
      interruptTurn: async () => true,
      dispose: async () => {},
    };

    bridge = createCodexBridgeServer({
      dataDir,
      driverManager: mockDriver,
      env: { ...process.env, CODEX_COOLDOWN_SEC: '600', CODEX_TASK_MAX_ROUNDS: '2', CODEX_DISABLE_AGY_USAGE: '1' },
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await bridge.server.connect(serverTransport);
    client = new Client({ name: 'verifier-e2e-client', version: '1.0.0' });
    await client.connect(clientTransport);
  });

  after(async () => {
    await client?.close().catch(() => {});
    await bridge?.dispose().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('enforces read-only codex_review, 1x no_op_refusal nudge, and 429 cooldown + clear_cooldown', async () => {
    // 1. codex_review forces read-only and the medium effort floor
    let capturedReviewParams = null;
    turnBehavior = async (params) => {
      capturedReviewParams = params;
      return {
        threadId: 'thr_rev_1',
        assistantText: 'No blockers found.',
        usage: { inputTokens: 500, cachedInputTokens: 200, outputTokens: 50 },
        rateLimits: null,
        eventsCount: 2,
        interrupted: false,
        driverUsed: 'app-server',
      };
    };

    const revRes = await client.callTool({
      name: 'codex_review',
      arguments: { cwd: repoDir, targetDiff: '+export const mul = (a, b) => a * b;', criteria: ['Correctness'] },
    });
    assert.equal(capturedReviewParams.sandbox, 'read-only');
    assert.equal(capturedReviewParams.effort, 'medium');
    assert.equal(revRes.structuredContent.status, 'succeeded');

    // 2. no_op_refusal nudges at most once then fails with ESCALATE_TO_MASTER
    let noOpCalls = 0;
    turnBehavior = async () => {
      noOpCalls += 1;
      return {
        threadId: 'thr_noop',
        assistantText: 'Please clarify what you want.',
        usage: { inputTokens: 300, cachedInputTokens: 100, outputTokens: 40 },
        rateLimits: null,
        eventsCount: 1,
        interrupted: false,
        driverUsed: 'app-server',
      };
    };
    const noOpRes = await client.callTool({
      name: 'codex_run',
      arguments: {
        scopeKey: 'noop-test',
        cwd: repoDir,
        isolated: true,
        contract: { objective: 'Edit math.mjs', targetFiles: ['math.mjs'] },
      },
    });
    assert.equal(noOpCalls, 2, 'Expected initial turn + exactly 1 nudge');
    assert.equal(noOpRes.structuredContent.status, 'no_op_refusal');
    assert.equal(noOpRes.structuredContent.escalation, 'ESCALATE_TO_MASTER');
    // Clean up pending worktree from noop test
    if (noOpRes.structuredContent.worktreePath) {
      await client.callTool({
        name: 'codex_manage',
        arguments: { action: 'discard_worktree', jobId: noOpRes.structuredContent.jobId },
      });
    }

    // 3. 429 RateLimitError trips cooldown and blocks next dispatch until clear_cooldown
    turnBehavior = async () => {
      throw new RateLimitError('HTTP 429 Too Many Requests');
    };
    const rlRes = await client.callTool({
      name: 'codex_run',
      arguments: { scopeKey: 'rl-test', cwd: repoDir, contract: { objective: 'Trigger 429' } },
    });
    assert.equal(rlRes.structuredContent.status, 'rate_limited');
    assert.equal(rlRes.structuredContent.escalation, 'ESCALATE_TO_MASTER');
    assert.equal(rlRes.structuredContent.quotaPressure, 'critical');
    const status = await client.callTool({ name: 'codex_manage', arguments: { action: 'status' } });
    assert.equal(status.structuredContent.circuit.status, 'cooldown');
    assert.ok(status.structuredContent.circuit.cooldownUntil);

    const blockedDisp = await client.callTool({
      name: 'codex_dispatch',
      arguments: { scopeKey: 'rl-blocked', cwd: repoDir, contract: { objective: 'Should be blocked' } },
    });
    assert.equal(blockedDisp.structuredContent.status, 'rate_limited');

    const clearRes = await client.callTool({
      name: 'app_control',
      arguments: { action: 'clear_cooldown' },
    });
    assert.equal(clearRes.structuredContent.ok, true);
    assert.equal(clearRes.structuredContent.circuit.status, 'ready');
  });

  it('runs codex_dispatch (isolated worktree) -> codex_collect -> app_get_state -> codex_manage(merge_worktree)', async () => {
    turnBehavior = async ({ cwd, onActivity, onEvent }) => {
      onEvent?.({ type: 'turn/started' });
      onActivity?.({ phase: 'editing', liveActivity: 'Editing math.mjs' });
      fs.writeFileSync(
        path.join(cwd, 'math.mjs'),
        'export const add = (a, b) => a + b;\nexport const mul = (a, b) => a * b;\n',
        'utf8',
      );
      return {
        threadId: 'thr_math_1',
        assistantText: 'Added mul() to math.mjs.',
        usage: { inputTokens: 2000, cachedInputTokens: 1600, outputTokens: 250 },
        rateLimits: null,
        eventsCount: 5,
        interrupted: false,
        driverUsed: 'app-server',
      };
    };

    const disp = await client.callTool({
      name: 'codex_dispatch',
      arguments: {
        scopeKey: 'math-ops',
        cwd: repoDir,
        conversationId: 'conv-e2e-1',
        isolated: true,
        contract: {
          objective: 'Add mul(a, b) export',
          targetFiles: ['math.mjs'],
          verifyCommand: 'node check.mjs',
        },
      },
    });
    const jobId = disp.structuredContent.jobId;
    assert.ok(jobId);
    assert.ok(disp.structuredContent.worktreePath);
    const active = (await client.callTool({ name: 'app_get_state', arguments: {} })).structuredContent.activeJobs;
    const activeJob = active.find((job) => job.jobId === jobId);
    assert.equal(activeJob?.reportUri, disp.structuredContent.reportUri);
    assert.equal(activeJob?.objective, 'Add mul(a, b) export');
    assert.deepEqual(activeJob?.targetFiles, ['math.mjs']);
    assert.equal(activeJob?.model, 'gpt-6.3-astra');

    const coll = await client.callTool({
      name: 'codex_collect',
      arguments: { jobId },
    });
    const receipt = coll.structuredContent;
    assert.equal(receipt.status, 'succeeded');
    const snapshot = bridge.stateStore.readJobState(jobId);
    assert.equal(snapshot.status, 'succeeded');
    assert.equal(snapshot.family, 'codex');
    assert.ok(snapshot.finishedAtMs >= snapshot.startedAtMs);
    assert.deepEqual(snapshot.receipt, receipt);
    assert.ok(receipt.filesChanged.includes('math.mjs'));
    assert.equal(receipt.verification.passed, true);
    assert.ok(JSON.stringify(receipt).length <= 3500);
    assert.ok(fs.existsSync(receipt.logPath));
    assert.ok(fs.existsSync(receipt.diffPath));
    assert.equal(receipt.reportUri, pathToFileURL(receipt.reportPath).href);
    assert.match(fs.readFileSync(receipt.reportPath, 'utf8'), /Add mul\(a, b\) export/);
    assert.equal(receipt.quotaPressure, undefined);
    assert.equal(bridge.stateStore.getActiveJobs().find((job) => job.jobId === jobId)?.reportPath, receipt.reportPath);
    assert.equal(bridge.stateStore.readMetrics().find((metric) => metric.jobId === jobId)?.reportUri, receipt.reportUri);

    // Before merge: main repo should still not have mul(), and app_get_state shows pending worktree
    assert.equal(fs.readFileSync(path.join(repoDir, 'math.mjs'), 'utf8').includes('mul'), false);
    const stateBefore = (await client.callTool({ name: 'app_get_state', arguments: {} })).structuredContent;
    assert.equal(stateBefore.pendingWorktrees.find((w) => w.jobId === jobId)?.reportUri, receipt.reportUri);
    assert.equal(stateBefore.threads.some((t) => t.scopeKey === 'math-ops'), true);
    assert.equal(stateBefore.recentRuns.find((r) => r.jobId === jobId)?.reportUri, receipt.reportUri);
    assert.equal(stateBefore.quota.source, 'official');
    assert.equal(stateBefore.quota.fiveHour.usedPercent, 25);
    assert.equal(stateBefore.quota.fiveHour.remainingPercent, 75);
    assert.equal(stateBefore.quota.weekly.remainingPercent, 90);
    assert.deepEqual(stateBefore.models.available.find(({ id }) => id === stateBefore.models.defaultModel).supportedEfforts.map(({ id }) => id),
      ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

    // Merge worktree back into main repo
    const merged = await client.callTool({
      name: 'codex_manage',
      arguments: { action: 'merge_worktree', jobId },
    });
    assert.equal(merged.structuredContent.merged, true);
    assert.equal(fs.readFileSync(path.join(repoDir, 'math.mjs'), 'utf8').includes('export const mul'), true);
  });

  it('discovers the latest catalog and preserves explicit routing at low quota', async () => {
    const calls = [];
    let releaseTurn;
    const turnGate = new Promise((resolve) => { releaseTurn = resolve; });
    turnBehavior = async ({ model, effort }) => {
      calls.push({ model, effort });
      await turnGate;
      return { threadId: 'thr_routing', assistantText: 'Review completed.' };
    };
    const call = async (name, args = {}) => (await client.callTool({ name, arguments: args })).structuredContent;
    usedQuota = 95;
    await call('app_set_preferences', { routingProfile: 'saver' });
    const status = await call('codex_manage', { action: 'status' });
    assert.deepEqual(status.routing, { profile: 'saver', profiles: ['balanced', 'quality', 'saver'] });
    assert.equal(status.models.latestSol, 'gpt-6.2-sol');
    assert.equal(status.models.latestAstra, 'gpt-6.3-astra');
    assert.equal(status.models.defaultModel, status.models.latestAstra);
    assert.equal(status.models.cliDefaultModel, status.models.latestAstra);
    assert.ok(status.models.available.find(({ id }) => id === status.models.latestAstra).supportedEfforts.some(({ id }) => id === 'xhigh'));
    assert.deepEqual(status.agyModels.preferredCliModels, ['gemini-4-hydrogen-high', 'gemini-4-neon-high']);
    assert.deepEqual(status.agyModels.avoidedFamilies, ['carbon']);
    assert.deepEqual(status.quota, {
      source: 'official', fiveHourRemainingPct: 5, weeklyRemainingPct: 90,
      fiveHourResetsInSec: 3600, weeklyResetsInSec: 86400,
    });

    const pending = await call('codex_dispatch', {
      scopeKey: 'model-routing', cwd: repoDir, effort: 'xhigh', model: status.models.latestAstra,
      routingReason: ' Multi-round\n   diagnosis ',
    });
    const reason = 'Multi-round diagnosis';
    try {
      assert.equal(pending.routingReason, reason);
      const persisted = bridge.stateStore.getActiveJobs().find(({ jobId }) => jobId === pending.jobId);
      const state = await call('app_get_state');
      const active = state.activeJobs.find(({ jobId }) => jobId === pending.jobId);
      for (const job of [persisted, active]) {
        assert.equal(job.model, status.models.latestAstra);
        assert.equal(job.effort, 'xhigh');
        assert.equal(job.routingReason, reason);
        assert.equal(Object.hasOwn(job, 'fallbackApplied'), false);
      }
    } finally {
      releaseTurn();
    }
    const receipt = await call('codex_collect', { jobId: pending.jobId });
    const metric = bridge.stateStore.readMetrics().find(({ jobId }) => jobId === pending.jobId);
    const state = await call('app_get_state');
    const recent = state.recentRuns.find(({ jobId }) => jobId === pending.jobId);
    for (const run of [metric, recent]) {
      assert.equal(run.routingReason, reason);
      assert.equal(run.model, status.models.latestAstra);
      assert.equal(run.effort, 'xhigh');
      assert.equal(Object.hasOwn(run, 'requestedModel'), false);
      assert.equal(Object.hasOwn(run, 'fallbackReason'), false);
    }
    assert.match(fs.readFileSync(receipt.reportPath, 'utf8'), /- \*\*Routing Reason\*\*: Multi-round diagnosis/);
    assert.equal(receipt.quotaPressure, undefined);
    assert.deepEqual(calls[0], { model: status.models.latestAstra, effort: 'xhigh' });

    for (const effort of [undefined, 'auto', 'none', 'low']) {
      const review = await call('codex_review', { cwd: repoDir, effort, routingReason: '  ' });
      assert.equal(review.status, 'succeeded');
      assert.deepEqual(calls.at(-1), { model: status.models.latestAstra, effort: 'medium' });
      assert.equal(bridge.stateStore.readMetrics().find(({ jobId }) => jobId === review.jobId).routingReason, null);
    }
    const highOnly = await call('codex_review', { cwd: repoDir, model: 'gpt-6.2-astra' });
    assert.equal(highOnly.status, 'succeeded');
    assert.deepEqual(calls.at(-1), { model: 'gpt-6.2-astra', effort: 'high' });
    const lowOnly = await call('codex_review', { cwd: repoDir, model: 'gpt-6-luna', effort: 'low' });
    assert.equal(lowOnly.status, 'succeeded');
    assert.deepEqual(calls.at(-1), { model: 'gpt-6-luna', effort: 'medium' });

    const sync = await call('codex_run', {
      scopeKey: 'sync-routing', cwd: repoDir, model: status.models.latestSol, effort: 'high',
      routingReason: 'Read-only reconnaissance', objective: 'Inspect routing options',
    });
    assert.equal(sync.status, 'succeeded');
    assert.deepEqual(calls.at(-1), { model: status.models.latestSol, effort: 'high' });
    assert.match(fs.readFileSync(sync.reportPath, 'utf8'), /Routing Reason.*Read-only reconnaissance/);

    for (const name of ['codex_run', 'codex_dispatch', 'codex_review']) {
      const invalid = await client.callTool({ name, arguments: {
        scopeKey: 'invalid-reason', cwd: repoDir, routingReason: 'x'.repeat(121),
      } });
      assert.equal(invalid.isError, true);
    }
    usedQuota = 25;
    await call('app_set_preferences', { routingProfile: 'balanced' });
  });

  it('defaults to the latest Astra at medium effort when only Astra is available', async () => {
    const call = async (name, args) => (await client.callTool({ name, arguments: args })).structuredContent;
    const calls = [];
    turnBehavior = async ({ model, effort }) => {
      calls.push({ model, effort });
      return { threadId: 'thr_astra', assistantText: 'Architecture reviewed.' };
    };
    try {
      onlyAstra = true;
      await call('app_control', { action: 'refresh_models' });
      const review = await call('codex_review', { cwd: repoDir });
      assert.equal(review.status, 'succeeded');
      assert.deepEqual(calls, [{ model: 'gpt-6.3-astra', effort: 'medium' }]);
      const explicit = await call('codex_review', { cwd: repoDir, model: 'gpt-6.3-astra', effort: 'xhigh' });
      assert.equal(explicit.status, 'succeeded');
      assert.deepEqual(calls[1], { model: 'gpt-6.3-astra', effort: 'xhigh' });
    } finally {
      onlyAstra = false;
      await call('app_control', { action: 'refresh_models' });
    }
  });

  it('unifies Superagent, active workers, and recent runs while generating native AGY reports', async () => {
    const store = bridge.stateStore;
    const conversationId = 'conv-unified-monitor';
    const parentPath = path.join(tmpDir, 'parent-monitor.jsonl');
    const childPath = path.join(tmpDir, 'child-monitor.jsonl');
    const now = Date.now();
    fs.writeFileSync(parentPath, '{"model":"gemini-4-carbon-high"}\n');
    store.setSession('disabled-monitor', { enabled: false, superagentModel: 'gemini-4-krypton-high' });
    store.setSession(conversationId, {
      enabled: true, modelName: 'Auto', superagentModel: 'gemini-4-neon-high', transcriptPath: parentPath, clientSurface: 'ide',
    });
    const liveRecord = upsertAgySubagent(dataDir, conversationId, {
      childConversationId: 'child-monitor-live', logPath: childPath,
      role: '[Flash] Audit setup', cleanRole: 'Audit setup', typeName: 'reviewer',
      requestedModel: 'flash', routingReason: 'Independent audit', objective: 'Check local setup', status: 'running', startedAtMs: now - 1000,
    });
    const planner = {
      type: 'PLANNER_RESPONSE', model: 'gemini-4-hydrogen-tiered-high',
      thinking: 'Checking configuration defaults', input_tokens: 100, cache_read_tokens: 50, output_tokens: 8,
      tool_calls: [{ name: 'view_file', args: { Path: 'settings.json' } }], status: 'RUNNING',
    };
    fs.writeFileSync(childPath, `${JSON.stringify(planner)}\n`);
    store.upsertActiveJob({
      jobId: 'codex-monitor-active', conversationId, scopeKey: 'Diagnose worker routing',
      startedAt: new Date(now - 5000).toISOString(), status: 'running',
      family: 'codex', model: 'gpt-6.2-sol', resolvedModel: 'gpt-6.2-sol',
      effort: 'medium', routingReason: 'Standard engineering',
    });
    store.upsertActiveJob({
      jobId: 'codex-monitor-uncollected', conversationId, status: 'succeeded', collected: false,
      startedAt: new Date(now).toISOString(),
    });
    for (let i = 0; i < 8; i += 1) {
      store.appendMetric({ jobId: `codex-history-${i}`, conversationId, status: 'succeeded', model: 'gpt-6.2-sol' });
    }

    const call = async (name, args = {}) => (await client.callTool({ name, arguments: args })).structuredContent;
    try {
      const state = await call('app_get_state');
      assert.deepEqual(state.superagent, {
        conversationId, modelId: 'gemini-4-carbon-high', displayName: 'Gemini 4 Carbon', shortName: 'Carbon', clientSurface: 'ide',
      });
      const relevant = state.activeJobs.filter((job) => job.jobId === liveRecord.jobId || job.jobId.startsWith('codex-monitor'));
      assert.deepEqual(relevant.map((job) => [job.family, job.jobId]), [
        ['agy', liveRecord.jobId], ['codex', 'codex-monitor-active'], ['codex', 'codex-monitor-uncollected'],
      ]);
      const [agy, codex] = relevant;
      assert.equal(agy.mode, 'subagent');
      assert.equal(agy.scopeKey, 'Audit setup');
      assert.equal(agy.model, 'gemini-4-hydrogen-tiered-high');
      assert.equal(agy.requestedModel, 'flash');
      assert.equal(agy.resolvedModel, agy.model);
      assert.equal(agy.effort, null);
      assert.equal(agy.routingReason, 'Independent audit');
      assert.equal(agy.logUri, pathToFileURL(childPath).href);
      assert.equal(agy.diffUri, null);
      assert.equal(agy.reportUri, null);
      assert.deepEqual(agy.reasoningLines, ['Checking configuration defaults']);
      assert.deepEqual(agy.timeline, ['view_file settings.json']);
      assert.deepEqual(agy.liveUsage, { inputTokens: 100, cachedInputTokens: 50, outputTokens: 8 });
      assert.equal(codex.model, 'gpt-6.2-sol');
      assert.equal(codex.resolvedModel, 'gpt-6.2-sol');
      assert.equal(codex.routingReason, 'Standard engineering');

      const status = await call('codex_manage', { action: 'status' });
      assert.deepEqual(status.superagent, state.superagent);
      assert.ok(status.activeJobs.some((job) => job.jobId === liveRecord.jobId && job.family === 'agy'));
      assert.ok(status.activeJobs.some((job) => job.jobId === codex.jobId && job.family === 'codex'
        && job.model === 'gpt-6.2-sol' && job.effort === 'medium' && job.routingReason === 'Standard engineering'));

      fs.appendFileSync(childPath, `${JSON.stringify({
        type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Configuration checked.', created_at: new Date().toISOString(),
      })}\n`);
      const completed = await call('app_get_state');
      assert.ok(!completed.activeJobs.some((job) => job.jobId === liveRecord.jobId));
      assert.equal(completed.recentRuns.length, 8);
      const [agyRun, legacyRun] = completed.recentRuns;
      assert.equal(agyRun.family, 'agy');
      assert.equal(agyRun.jobId, liveRecord.jobId);
      assert.equal(agyRun.status, 'succeeded');
      assert.equal(agyRun.model, 'gemini-4-hydrogen-tiered-high');
      assert.equal(agyRun.requestedModel, 'flash');
      assert.equal(agyRun.resolvedModel, agyRun.model);
      assert.equal(agyRun.effort, null);
      assert.equal(agyRun.hitRate, 0.5);
      assert.equal(agyRun.routingReason, 'Independent audit');
      assert.equal(agyRun.logUri, agy.logUri);
      assert.equal(legacyRun.family, 'codex');
      assert.equal(legacyRun.jobId, 'codex-history-7');
      assert.equal(legacyRun.resolvedModel, null);
      assert.equal(legacyRun.routingReason, null);
      assert.equal(completed.recentRuns.at(-1).jobId, 'codex-history-1');
      assert.match(agyRun.reportUri, /\.md$/);
      const report = fs.readFileSync(fileURLToPath(agyRun.reportUri), 'utf8');
      assert.match(report, /AGY Subagent Run: Audit setup/);
      assert.match(report, /flash · Hydrogen/);
      assert.match(report, /Configuration checked\./);
      await call('app_get_state');
      assert.equal(store.readMetrics().filter((row) => row.jobId === liveRecord.jobId).length, 1);
    } finally {
      store.removeActiveJob(conversationId, 'codex-monitor-active');
      store.removeActiveJob(conversationId, 'codex-monitor-uncollected');
    }
  });

  it('isolates Codex threads per conversationId while reusing threads within the same conversation', async () => {
    usedQuota = 20;
    const seen = [];
    let counter = 0;
    turnBehavior = async ({ threadId }) => {
      counter += 1;
      const resolvedThreadId = threadId || `thr_iso_${counter}`;
      seen.push({ receivedThreadId: threadId, returnedThreadId: resolvedThreadId });
      return { threadId: resolvedThreadId, assistantText: 'Done.' };
    };
    const call = async (name, args = {}) => (await client.callTool({ name, arguments: args })).structuredContent;
    const runScoped = async (conversationId) => {
      const { jobId } = await call('codex_dispatch', {
        scopeKey: 'shared-domain',
        conversationId,
        cwd: repoDir,
      });
      return call('codex_collect', { jobId });
    };

    const r1 = await runScoped('conv-session-1');
    const r2 = await runScoped('conv-session-1');
    const r3 = await runScoped('conv-session-2');

    assert.equal(seen[0].receivedThreadId, null);
    assert.equal(seen[1].receivedThreadId, r1.threadId);
    assert.equal(r2.threadId, r1.threadId);
    assert.equal(seen[2].receivedThreadId, null);
    assert.notEqual(r3.threadId, r1.threadId);

    const state = await call('app_get_state');
    const domainThreads = state.threads.filter((t) => t.scopeKey === 'shared-domain');
    assert.equal(domainThreads.length, 2);
    assert.ok(domainThreads.some((t) => t.conversationId === 'conv-session-1'));
    assert.ok(domainThreads.some((t) => t.conversationId === 'conv-session-2'));
  });

  it('streams live reasoning, timeline, output preview, and token usage on activeJobs', async () => {
    const call = async (name, args = {}) => (await client.callTool({ name, arguments: args })).structuredContent;

    let releaseTurn;
    const turnGate = new Promise((resolve) => { releaseTurn = resolve; });
    let eventsEmitted;
    const emittedReady = new Promise((resolve) => { eventsEmitted = resolve; });

    turnBehavior = async ({ onEvent, onActivity }) => {
      onActivity?.({ phase: 'thinking', liveActivity: 'Inspecting scheduler invariants' });
      onEvent?.({
        type: 'item/reasoning/summaryTextDelta',
        params: { delta: '**Checking token bucket math**\nVerifying edge cases\n' },
      });
      onEvent?.({
        type: 'item/started',
        params: { item: { type: 'commandExecution', command: 'node --test math.test.mjs' } },
      });
      onEvent?.({
        type: 'thread/tokenUsage/updated',
        params: { tokenUsage: { last: { inputTokens: 12000, cachedInputTokens: 9600, outputTokens: 320 } } },
      });
      onEvent?.({
        type: 'item/agentMessage/delta',
        params: { delta: 'Patched precision clamp and verified tests.' },
      });
      eventsEmitted();
      await turnGate;
      return {
        threadId: 'thr_live_1',
        assistantText: 'Patched precision clamp and verified tests.',
        usage: { inputTokens: 12000, cachedInputTokens: 9600, outputTokens: 320 },
      };
    };

    const disp = await call('codex_dispatch', {
      scopeKey: 'live-monitor-test',
      conversationId: 'conv-live-ui',
      cwd: repoDir,
      contract: {
        objective: 'Stream live monitor progress fields',
        targetFiles: ['math.mjs'],
        verifyCommand: 'none',
      },
    });
    await emittedReady;

    const liveState = await call('app_get_state');
    const liveJob = liveState.activeJobs.find((j) => j.jobId === disp.jobId);
    assert.ok(liveJob, 'Expected running job in app_get_state().activeJobs');
    assert.equal(liveJob.status, 'running');
    assert.equal(liveJob.objective, 'Stream live monitor progress fields');
    assert.deepEqual(liveJob.targetFiles, ['math.mjs']);
    assert.equal(liveJob.model, 'gpt-6.3-astra');
    assert.ok(liveJob.reasoningLines.includes('Checking token bucket math'));
    assert.ok(liveJob.reasoningLines.includes('Verifying edge cases'));
    assert.ok(liveJob.timeline.some((entry) => entry.includes('node --test math.test.mjs')));
    assert.match(liveJob.messagePreview, /Patched precision clamp/);
    assert.deepEqual(liveJob.liveUsage, { inputTokens: 12000, cachedInputTokens: 9600, outputTokens: 320 });

    releaseTurn();
    await call('codex_collect', { jobId: disp.jobId });

    const cfgBefore = await call('codex_manage', { action: 'get_config' });
    assert.equal(cfgBefore.ok, true);
    assert.equal(cfgBefore.config.routingProfile, 'balanced');
    assert.equal(cfgBefore.models.defaultModel, 'gpt-6.3-astra');
    assert.equal(cfgBefore.models.latestAstra, 'gpt-6.3-astra');
    assert.deepEqual(cfgBefore.agyModels.avoidedFamilies, ['carbon']);

    const cfgSet = await call('codex_manage', { action: 'set_config', routingProfile: 'quality' });
    assert.equal(cfgSet.ok, true);
    assert.equal(cfgSet.config.routingProfile, 'quality');
    assert.deepEqual(cfgSet.routing, { profile: 'quality', profiles: ['balanced', 'quality', 'saver'] });
    assert.deepEqual((await call('app_get_state')).routing, cfgSet.routing);
    assert.deepEqual((await call('codex_manage', { action: 'get_config' })).config, cfgSet.config);
    await call('codex_manage', { action: 'set_config', routingProfile: 'balanced' });

    // Verify cancel on a running job succeeds cleanly without ReferenceError
    let releaseCancelTurn;
    const cancelGate = new Promise((resolve) => { releaseCancelTurn = resolve; });
    turnBehavior = async ({ signal }) => {
      signal?.addEventListener('abort', () => releaseCancelTurn(), { once: true });
      await cancelGate;
      return { threadId: 'thr_cancel', assistantText: '', interrupted: true };
    };
    const cancelDisp = await call('codex_dispatch', {
      scopeKey: 'cancel-regression',
      conversationId: 'conv-live-ui',
      cwd: repoDir,
      contract: { objective: 'Test cancel_job' },
    });
    const cancelRes = await call('codex_manage', { action: 'cancel', jobId: cancelDisp.jobId });
    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.canceled, true);
  });
});

it('cancels by conversation during dispatch setup and distinguishes an interrupt request from termination', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-bridge-cancel-'));
  const gate = () => {
    let release;
    const promise = new Promise((resolve) => { release = resolve; });
    return { release, promise };
  };
  const preparing = gate();
  const allowSetup = gate();
  const allowExit = gate();
  let turns = 0;
  let signal;
  const driver = {
    async listModels() { preparing.release(); await allowSetup.promise; return { available: [] }; },
    getRateLimits: async () => null,
    getActiveDriverName: () => 'mock',
    async runTurn(params) { turns++; signal = params.signal; await allowExit.promise; return { interrupted: true }; },
    dispose: async () => {},
  };
  const bridge = createCodexBridgeServer({ dataDir, driverManager: driver, env: { CODEX_TEST_OFFLINE: '1' } });
  const [transport, peer] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'cancel-test', version: '1' });
  t.after(async () => {
    allowSetup.release();
    allowExit.release();
    await client.close();
    await bridge.dispose();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  await bridge.server.connect(peer);
  await client.connect(transport);
  const call = async (name, args) => (await client.callTool({ name, arguments: args })).structuredContent;
  const review = (conversationId) => call('codex_review', { conversationId, cwd: dataDir, objective: 'review', waitSec: 0 });
  const cancel = (conversationId) => call('codex_manage', { action: 'cancel', conversationId });
  const slow = review('T-slow');
  await preparing.promise;
  assert.equal((await cancel('T-slow')).terminated, true);
  allowSetup.release();
  assert.equal((await slow).status, 'canceled');
  assert.equal(turns, 0);

  const running = await review('T-running');
  const canceled = await cancel('T-running');
  assert.equal(canceled.jobId, running.jobId);
  assert.equal(canceled.terminated, false);
  assert.ok(signal.aborted);
  assert.equal((await call('codex_collect', { jobId: running.jobId, waitSec: 0 })).status, 'running');
  allowExit.release();
  assert.equal((await call('codex_collect', { jobId: running.jobId, waitSec: 1 })).status, 'canceled');
  assert.equal((await cancel('T-running')).terminated, true);
  assert.equal((await cancel('unknown')).ok, false);
});
