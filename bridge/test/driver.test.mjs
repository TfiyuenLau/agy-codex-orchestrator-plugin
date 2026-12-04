import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createDriverManager,
  RateLimitError,
  ProtocolIncompatibleError,
  normalizeRateLimits,
} from '../driver/interface.mjs';
import { createAppServerDriver } from '../driver/app-server-driver.mjs';
import { createExecJsonDriver } from '../driver/exec-json-driver.mjs';
import { resolveCodexCommand } from '../platform.mjs';

function createMockChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = (sig = 'SIGTERM') => {
    if (child.killed) return;
    child.killed = true;
    process.nextTick(() => {
      child.emit('exit', null, sig);
      child.emit('close', null, sig);
    });
  };
  return child;
}

function attachNdjsonReader(stream, onMsg) {
  let buf = '';
  stream.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      onMsg(JSON.parse(line));
    }
  });
}

describe('AppServerDriver (mock NDJSON JSON-RPC)', () => {
  it('completes initialize, model/list, multi-turn delta usage, liveActivity, approval decline, rateLimits, and interrupt', async () => {
    const child = createMockChild();
    const receivedRequests = [];
    const clientRepliesToServer = [];

    const send = (obj) => child.stdout.write(`${JSON.stringify(obj)}\n`);

    attachNdjsonReader(child.stdin, (msg) => {
      // Response from client to server-initiated request
      if (msg.id !== undefined && msg.method === undefined) {
        clientRepliesToServer.push(msg);
        return;
      }
      receivedRequests.push(msg);

      // Note: omit "jsonrpc":"2.0" on server responses just like real codex-cli 0.173.0
      if (msg.method === 'initialize') {
        send({ id: msg.id, result: { userAgent: 'codex-cli/0.173.0', platformOs: 'windows' } });
      } else if (msg.method === 'model/list') {
        send({
          id: msg.id,
          result: {
            data: [
              {
                id: 'gpt-6.2-sol', model: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol', isDefault: true,
                defaultReasoningEffort: 'xhigh',
                supportedReasoningEfforts: ['xhigh', 'max', 'ultra', 'minimal', 'none', 'custom']
                  .map((reasoningEffort) => ({ reasoningEffort, description: `Description for ${reasoningEffort}` })),
              },
              { id: 'gpt-5.4-codex', model: 'gpt-5.4-codex', displayName: 'GPT-5.4 Codex', isDefault: false },
            ],
            nextCursor: null,
          },
        });
      } else if (msg.method === 'config/read') {
        send({ id: msg.id, result: { config: { model: 'gpt-6.2-sol' } } });
      } else if (msg.method === 'account/read') {
        send({ id: msg.id, result: { account: { type: 'chatgpt', email: 'dev@example.com' }, requiresOpenaiAuth: true } });
      } else if (msg.method === 'account/rateLimits/read') {
        const nowSec = Math.floor(Date.now() / 1000);
        send({
          id: msg.id,
          result: {
            rateLimits: {
              primary: { usedPercent: 34, windowDurationMins: 300, resetsAt: nowSec + 3600 },
              secondary: { usedPercent: 21, windowDurationMins: 10080, resetsAt: nowSec + 86400 },
            },
          },
        });
      } else if (msg.method === 'thread/start') {
        send({ id: msg.id, result: { thread: { id: 'thr_mock_1' } } });
      } else if (msg.method === 'thread/resume') {
        send({ id: msg.id, result: { thread: { id: msg.params.threadId } } });
      } else if (msg.method === 'turn/start') {
        const tid = msg.params.threadId;
        const promptText = msg.params.input?.[0]?.text || '';
        const turnId = promptText.includes('INTERRUPT') ? 'turn_int' : promptText.includes('TURN2') ? 'turn_2' : 'turn_1';
        send({ id: msg.id, result: { turn: { id: turnId, status: 'running' } } });

        // Emit server-initiated approval request to verify safe auto-decline
        if (turnId === 'turn_1') {
          send({ id: 9001, method: 'item/commandExecution/requestApproval', params: { command: 'rm -rf /' } });
          send({ method: 'turn/started', params: { threadId: tid, turn: { id: turnId } } });
          send({
            method: 'item/started',
            params: { threadId: tid, item: { type: 'fileChange', changes: [{ path: 'src/queue.mjs' }] } },
          });
          send({
            method: 'item/started',
            params: { threadId: tid, item: { type: 'commandExecution', command: 'npm test' } },
          });
          send({
            method: 'thread/tokenUsage/updated',
            params: { threadId: tid, tokenUsage: { total: { inputTokens: 1000, cachedInputTokens: 700, outputTokens: 200 } } },
          });
          send({
            method: 'item/completed',
            params: { threadId: tid, item: { id: 'msg1', type: 'agentMessage', text: 'Done implementing queue.' } },
          });
          send({ method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } });
        } else if (turnId === 'turn_2') {
          send({
            method: 'thread/tokenUsage/updated',
            params: { threadId: tid, tokenUsage: { total: { inputTokens: 1500, cachedInputTokens: 1150, outputTokens: 320 } } },
          });
          send({
            method: 'turn/completed',
            params: {
              threadId: tid,
              turn: { id: turnId, status: 'completed', items: [{ type: 'agentMessage', text: 'Turn 2 ok.' }] },
            },
          });
        }
      } else if (msg.method === 'turn/interrupt') {
        send({ id: msg.id, result: {} });
        send({
          method: 'turn/completed',
          params: { threadId: msg.params.threadId, turn: { id: msg.params.turnId, status: 'interrupted' } },
        });
      }
    });

    const driver = createAppServerDriver({
      spawnFn: () => child,
      resolveCommandFn: () => ({ command: 'mock-codex', baseArgs: [], useShell: false }),
    });

    try {
      const status = await driver.getStatus();
      assert.equal(status.active, 'app-server');
      assert.equal(status.version, '0.173.0');

      const models = await driver.listModels();
      assert.equal(models.defaultModel, 'gpt-6.2-sol');
      assert.equal(models.available.length, 2);
      assert.deepEqual(models.available[0], {
        id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', isDefault: true, defaultReasoningEffort: 'xhigh',
        supportedEfforts: [
          { id: 'xhigh', label: 'XHigh', description: 'Description for xhigh' },
          { id: 'max', label: 'Max', description: 'Description for max' },
          { id: 'ultra', label: 'Ultra', description: 'Description for ultra' },
          { id: 'minimal', label: 'Min', description: 'Description for minimal' },
          { id: 'none', label: 'None', description: 'Description for none' },
          { id: 'custom', label: 'Custom', description: 'Description for custom' },
        ],
      });
      assert.equal(models.available[1].defaultReasoningEffort, null);
      assert.deepEqual(models.available[1].supportedEfforts.map(({ label }) => label), ['Low', 'Med', 'High']);

      const auth = await driver.getAuthStatus();
      assert.deepEqual(auth, { signedIn: true, mode: 'chatgpt', accountEmail: 'dev@example.com' });

      const rl = await driver.getRateLimits();
      assert.equal(rl.source, 'official');
      assert.equal(rl.fiveHour.usedPercent, 34);
      assert.equal(rl.weekly.usedPercent, 21);

      const activities = [];
      const res1 = await driver.runTurn({
        cwd: 'D:\\repo',
        prompt: 'Implement queue',
        model: 'gpt-6.2-sol',
        effort: 'medium',
        sandbox: 'workspace-write',
        onActivity: (a) => activities.push(a),
      });

      assert.equal(res1.threadId, 'thr_mock_1');
      assert.equal(res1.assistantText, 'Done implementing queue.');
      assert.deepEqual(res1.usage, { inputTokens: 1000, cachedInputTokens: 700, outputTokens: 200 });
      assert.equal(activities.some((a) => a.phase === 'editing' && a.liveActivity.includes('queue.mjs')), true);
      assert.equal(activities.some((a) => a.phase === 'testing' && a.liveActivity.includes('npm test')), true);

      // Verify offline sandbox policy & auto-decline of server approval
      const turnStartReq = receivedRequests.find((r) => r.method === 'turn/start');
      assert.equal(turnStartReq.params.approvalPolicy, 'never');
      assert.equal(turnStartReq.params.sandboxPolicy.networkAccess, false);
      assert.deepEqual(clientRepliesToServer[0], { jsonrpc: '2.0', id: 9001, result: { decision: 'decline' } });

      // Turn 2 on same thread -> verify per-turn delta usage!
      const res2 = await driver.runTurn({
        cwd: 'D:\\repo',
        prompt: 'TURN2 polish',
        threadId: 'thr_mock_1',
      });
      assert.deepEqual(res2.usage, { inputTokens: 500, cachedInputTokens: 450, outputTokens: 120 });

      // Interrupt test
      const intPromise = driver.runTurn({
        cwd: 'D:\\repo',
        prompt: 'INTERRUPT me',
        threadId: 'thr_mock_1',
      });
      // Give turn/start a tick to register turnId
      await new Promise((r) => setTimeout(r, 20));
      const interruptedOk = await driver.interruptTurn('thr_mock_1');
      assert.equal(interruptedOk, true);
      const intRes = await intPromise;
      assert.equal(intRes.interrupted, true);
    } finally {
      await driver.dispose();
    }
  });
});

describe('ExecJsonDriver (mock JSONL fresh & resume)', () => {
  it('supplies standard effort metadata for the configured model', async (t) => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-driver-config-'));
    t.after(() => fs.rmSync(configDir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(configDir, 'config.toml'), 'model = "test-model"\n');
    const driver = createExecJsonDriver({ env: { CODEX_HOME: configDir } });
    const { available, defaultModel } = await driver.listModels();
    assert.equal(defaultModel, 'test-model');
    assert.equal(available[0].defaultReasoningEffort, null);
    assert.deepEqual(available[0].supportedEfforts.map(({ id }) => id), ['low', 'medium', 'high']);
  });

  it('parses JSONL events, passes offline flags for fresh and resume runs, and detects 429', async () => {
    const spawnCalls = [];

    const driver = createExecJsonDriver({
      resolveCommandFn: () => ({ command: 'mock-codex', baseArgs: [], useShell: false }),
      spawnFn: (_cmd, args) => {
        spawnCalls.push(args);
        const child = createMockChild();

        let promptReceived = '';
        child.stdin.on('data', (d) => { promptReceived += d.toString('utf8'); });
        child.stdin.on('end', () => {
          if (promptReceived.includes('TRIGGER_429')) {
            child.stdout.write(`${JSON.stringify({ type: 'turn.failed', error: { message: 'HTTP 429 rate limit exceeded', codexErrorInfo: 'rateLimitExceeded' } })}\n`);
            child.emit('close', 1);
            return;
          }
          const tid = args.includes('resume') ? 'thr_exec_1' : 'thr_exec_1';
          child.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: tid })}\n`);
          child.stdout.write(`${JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'node --test' } })}\n`);
          child.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: `Reply to: ${promptReceived}` } })}\n`);
          child.stdout.write(`${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 800, cached_input_tokens: 600, output_tokens: 150 } })}\n`);
          child.emit('close', 0);
        });
        return child;
      },
    });

    const activities = [];
    const r1 = await driver.runTurn({
      cwd: 'D:\\repo',
      prompt: 'Fresh task',
      model: 'gpt-6.2-sol',
      effort: 'medium',
      sandbox: 'workspace-write',
      onActivity: (a) => activities.push(a),
    });

    assert.equal(r1.threadId, 'thr_exec_1');
    assert.equal(r1.assistantText, 'Reply to: Fresh task');
    assert.deepEqual(r1.usage, { inputTokens: 800, cachedInputTokens: 600, outputTokens: 150 });
    assert.equal(activities.some((a) => a.phase === 'testing'), true);
    assert.ok(spawnCalls[0].includes('sandbox_workspace_write.network_access=false'));
    assert.ok(spawnCalls[0].includes('approval_policy="never"'));
    assert.ok(spawnCalls[0].includes('-s'));

    // Resume call must NOT include -s / -C (per codex-cli 0.173.0)
    const r2 = await driver.runTurn({
      cwd: 'D:\\repo',
      prompt: 'Follow-up task',
      threadId: 'thr_exec_1',
      sandbox: 'workspace-write',
    });
    assert.equal(r2.threadId, 'thr_exec_1');
    assert.ok(spawnCalls[1].includes('resume'));
    assert.equal(spawnCalls[1].includes('-s'), false);
    assert.equal(spawnCalls[1].includes('-C'), false);
    assert.ok(spawnCalls[1].includes('sandbox_workspace_write.network_access=false'));

    // 429 rate limit error detection
    await assert.rejects(
      () => driver.runTurn({ cwd: 'D:\\repo', prompt: 'TRIGGER_429' }),
      (err) => err instanceof RateLimitError && err.code === 'RATE_LIMITED',
    );
  });
});

describe('DriverManager (fallback & 429 propagation)', () => {
  it('falls back from app-server to exec-json on protocol error, but propagates 429 without fallback', async () => {
    let fallbackCalled = 0;

    // 1. 429 must NOT trigger fallback
    const manager429 = createDriverManager({
      primaryDriver: {
        name: 'app-server',
        async runTurn() {
          throw new RateLimitError('429 Too Many Requests');
        },
        async dispose() {},
      },
      fallbackDriver: {
        name: 'exec-json',
        async runTurn() {
          fallbackCalled += 1;
          return { threadId: 'fb', assistantText: 'should not run' };
        },
        async dispose() {},
      },
    });

    await assert.rejects(
      () => manager429.runTurn({ cwd: '.', prompt: 'hi' }),
      (err) => err instanceof RateLimitError && err.code === 'RATE_LIMITED',
    );
    assert.equal(fallbackCalled, 0);
    assert.equal(manager429.getActiveDriverName(), 'app-server');

    // 2. ProtocolIncompatibleError DOES trigger fallback to exec-json
    const managerFallback = createDriverManager({
      primaryDriver: {
        name: 'app-server',
        async getStatus() { throw new ProtocolIncompatibleError('unsupported'); },
        async runTurn() { throw new ProtocolIncompatibleError('method not found'); },
        async dispose() {},
      },
      fallbackDriver: {
        name: 'exec-json',
        async getStatus() { return { active: 'exec-json', status: 'ready', version: '0.173.0', lastError: null }; },
        async runTurn() {
          fallbackCalled += 1;
          return {
            threadId: 'fb_thr_1',
            assistantText: 'Fallback succeeded',
            usage: { inputTokens: 100, cachedInputTokens: 50, outputTokens: 20 },
            driverUsed: 'exec-json',
          };
        },
        async dispose() {},
      },
    });

    const res = await managerFallback.runTurn({ cwd: '.', prompt: 'hello' });
    assert.equal(fallbackCalled, 1);
    assert.equal(res.driverUsed, 'exec-json');
    assert.equal(res.assistantText, 'Fallback succeeded');
    assert.equal(managerFallback.getActiveDriverName(), 'exec-json');

    // normalizeRateLimits sanity check
    const norm = normalizeRateLimits({
      primary: { used_percent: 45.6, window_duration_mins: 300, resets_in_sec: 1200 },
      secondary: { used_percent: 12, window_duration_mins: 10080, resets_in_sec: 90000 },
    });
    assert.equal(norm.fiveHour.usedPercent, 45.6);
    assert.equal(norm.weekly.usedPercent, 12);
  });
});

describe('Live read-only smoke test against local codex app-server', () => {
  const manager = createDriverManager();

  after(async () => {
    await manager.dispose();
  });

  it('performs read-only initialize, model/list, and account/read cleanly if codex CLI is installed', async (t) => {
    if (process.env.CODEX_TEST_OFFLINE === '1') {
      t.skip('Offline verification skips live Codex calls');
      return;
    }
    const resolved = resolveCodexCommand(process.env);
    if (!resolved.command) {
      t.skip('codex CLI not found in PATH');
      return;
    }

    const status = await manager.getStatus();
    if (status.status === 'unavailable') {
      t.skip(`codex CLI unavailable: ${status.lastError}`);
      return;
    }

    assert.equal(status.active, 'app-server');
    assert.ok(status.version, 'Expected codex version string');

    const models = await manager.listModels();
    assert.ok(Array.isArray(models.available) && models.available.length > 0, 'Expected available models from model/list');
    assert.ok(models.defaultModel, 'Expected defaultModel');

    const auth = await manager.getAuthStatus();
    assert.equal(typeof auth.signedIn, 'boolean');

    // Rate limits may be null when signed out; must not throw
    const rl = await manager.getRateLimits();
    assert.ok(rl === null || rl.source === 'official');
  });
});
