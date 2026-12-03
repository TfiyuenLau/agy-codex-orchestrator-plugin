import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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
      env: { ...process.env, PLUGIN_DATA: dataDir },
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
      arguments: { selectedModel: 'gpt-6.2-sol', defaultEffort: 'high' },
    });
    assert.equal(prefRes.structuredContent?.ok, true);
    assert.equal(prefRes.structuredContent?.config?.selectedModel, 'gpt-6.2-sol');
    assert.equal(prefRes.structuredContent?.config?.defaultEffort, 'high');

    const stateRes = await client.callTool({ name: 'app_get_state', arguments: {} });
    const state = stateRes.structuredContent;
    assert.ok(state, 'Expected structuredContent from app_get_state');
    assert.equal(state.models.selected, 'gpt-6.2-sol');
    assert.equal(state.models.effort, 'high');
    assert.ok('auth' in state && 'driver' in state && 'quota' in state && 'cache' in state);
    assert.ok(Array.isArray(state.activeJobs));
    assert.ok(Array.isArray(state.pendingWorktrees));
    assert.ok(Array.isArray(state.threads));
    assert.ok(Array.isArray(state.recentRuns));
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

      fs.writeFileSync(path.join(srcDir, 'plugin.json'), JSON.stringify({ name: 'codex-orchestrator', version: '5.0.0' }));
      fs.writeFileSync(path.join(copyDir, 'plugin.json'), JSON.stringify({ name: 'codex-orchestrator', version: '5.0.0' }));

      // 1. Copy mode up-to-date (installedAt in the future relative to file mtime)
      fs.writeFileSync(
        path.join(copyDir, '.install-meta.json'),
        JSON.stringify({
          name: 'codex-orchestrator',
          version: '5.0.0',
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
          version: '5.0.0',
          mode: 'copy',
          sourceDir: srcDir,
          installedAt: new Date(Date.now() - 60_000).toISOString(),
        }),
      );
      const staleMtime = getPluginLifecycleMetadata({ pluginRoot: copyDir, env: { CODEX_PLUGINS_JSON: pluginsJson } });
      assert.equal(staleMtime.updateAvailable, true);

      // 3. Copy mode with version bump -> updateAvailable: true even with future installedAt
      fs.writeFileSync(path.join(srcDir, 'plugin.json'), JSON.stringify({ name: 'codex-orchestrator', version: '5.1.0' }));
      fs.writeFileSync(
        path.join(copyDir, '.install-meta.json'),
        JSON.stringify({
          name: 'codex-orchestrator',
          version: '5.0.0',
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
    git(['commit', '-m', 'init'], repoDir);

    turnBehavior = async () => ({
      threadId: 'thr_default',
      assistantText: 'ok',
      usage: { inputTokens: 1000, cachedInputTokens: 800, outputTokens: 100 },
      rateLimits: null,
      eventsCount: 3,
      interrupted: false,
      driverUsed: 'app-server',
    });

    const mockDriver = {
      getActiveDriverName: () => 'app-server',
      getStatus: async () => ({ active: 'app-server', status: 'ready', version: '0.173.0', lastError: null }),
      getAuthStatus: async () => ({ signedIn: true, mode: 'chatgpt', accountEmail: 'dev@example.com' }),
      startLogin: async () => ({ started: false, alreadySignedIn: true, authUrl: null, deviceCode: null, message: 'Signed in' }),
      listModels: async () => ({
        available: [{ id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', isDefault: true }],
        defaultModel: 'gpt-6.2-sol',
      }),
      getRateLimits: async () => ({
        source: 'official',
        fiveHour: { usedPercent: 25, resetsInSec: 3600 },
        weekly: { usedPercent: 10, resetsInSec: 86400 },
      }),
      runTurn: async (params) => turnBehavior(params),
      interruptTurn: async () => true,
      dispose: async () => {},
    };

    bridge = createCodexBridgeServer({
      dataDir,
      driverManager: mockDriver,
      env: { ...process.env, CODEX_COOLDOWN_SEC: '600', CODEX_TASK_MAX_ROUNDS: '2' },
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

    const coll = await client.callTool({
      name: 'codex_collect',
      arguments: { jobId, waitSec: 15 },
    });
    const receipt = coll.structuredContent;
    assert.equal(receipt.status, 'succeeded');
    assert.ok(receipt.filesChanged.includes('math.mjs'));
    assert.equal(receipt.verification.passed, true);
    assert.ok(JSON.stringify(receipt).length <= 3500);
    assert.ok(fs.existsSync(receipt.logPath));
    assert.ok(fs.existsSync(receipt.diffPath));

    // Before merge: main repo should still not have mul(), and app_get_state shows pending worktree
    assert.equal(fs.readFileSync(path.join(repoDir, 'math.mjs'), 'utf8').includes('mul'), false);
    const stateBefore = (await client.callTool({ name: 'app_get_state', arguments: {} })).structuredContent;
    assert.equal(stateBefore.pendingWorktrees.some((w) => w.jobId === jobId), true);
    assert.equal(stateBefore.threads.some((t) => t.scopeKey === 'math-ops'), true);
    assert.equal(stateBefore.recentRuns.some((r) => r.jobId === jobId), true);
    assert.equal(stateBefore.quota.source, 'official');
    assert.equal(stateBefore.quota.fiveHour.usedPercent, 25);

    // Merge worktree back into main repo
    const merged = await client.callTool({
      name: 'codex_manage',
      arguments: { action: 'merge_worktree', jobId },
    });
    assert.equal(merged.structuredContent.merged, true);
    assert.equal(fs.readFileSync(path.join(repoDir, 'math.mjs'), 'utf8').includes('export const mul'), true);
  });

  it('enforces read-only codex_review, 1x no_op_refusal nudge, and 429 cooldown + clear_cooldown', async () => {
    // 1. codex_review forces read-only and default high effort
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
    assert.equal(capturedReviewParams.effort, 'high');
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
});
