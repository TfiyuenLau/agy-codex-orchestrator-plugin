import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createStore, writeJson } from '../../gemini-gateway/store.mjs';
import { main } from '../../packages/cli/index.mjs';
import { createStateStore } from '../state-store.mjs';

const cli = fileURLToPath(new URL('../../packages/cli/index.mjs', import.meta.url));
const bridgeCli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const pendingId = 'T-0000000000000001';

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-orch-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const pluginDir = path.join(home, 'plugin data');
  const gatewayDir = path.join(home, '.gemini-codex-gateway');
  const env = { ...process.env, HOME: home, USERPROFILE: home, PLUGIN_DATA: pluginDir, CODEX_TEST_OFFLINE: '1' };
  return { pluginDir, gatewayDir, env };
}

function run(args, env = process.env, entry = cli) {
  return spawnSync(process.execPath, [entry, ...args], { windowsHide: true, encoding: 'utf8', timeout: 10_000, env });
}

test('unified help lists all subcommands and the alias', () => {
  for (const args of [[], ['--help'], ['-h']]) {
    const result = run(args);
    assert.equal(result.status, 0, result.stderr);
    for (const command of ['config', 'watch', 'gateway', 'plugin', 'agy-mcp']) {
      assert.match(result.stdout, new RegExp(`^  ${command}\\s`, 'm'));
    }
    assert.match(result.stdout, /codex-orch is an alias/);
  }
});

test('config reads legacy plugin JSON alongside gateway settings and updates the selected account', (t) => {
  const { env, pluginDir, gatewayDir } = fixture(t);
  const initial = run(['config', '--get', '--json'], env);
  assert.equal(initial.status, 0, initial.stderr);
  const legacy = run(['config', '--get', '--json'], env, bridgeCli);
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.deepEqual(JSON.parse(initial.stdout), {
    plugin: JSON.parse(legacy.stdout),
    gateway: { dataDir: gatewayDir, agyAccount: 'default', approvalThreshold: 25, projectCount: 0, pendingApprovalCount: 0 },
  });
  assert.equal(fs.existsSync(pluginDir), false);
  assert.equal(fs.existsSync(gatewayDir), false);

  const custom = `${gatewayDir} work`;
  const updated = run([
    'config', '--json', '--gateway-data-dir', custom, '--gateway-threshold', '30', '--agy-account', 'work',
    '--model', 'codex-test', '--effort', 'high', '--codex-low', '39', '--codex-crit', '19',
    '--codex-fallback-model', 'fallback-test', '--codex-fallback-effort', 'medium', '--agy-low', '33', '--agy-fallback', 'pro',
  ], env);
  assert.equal(updated.status, 0, updated.stderr);
  const result = JSON.parse(updated.stdout);
  assert.deepEqual(result.plugin, createStateStore(pluginDir).getConfig());
  assert.equal(result.plugin.selectedModel, 'codex-test');
  assert.equal(result.plugin.defaultEffort, 'high');
  assert.deepEqual(result.plugin.quotaPolicy, {
    codexLowQuotaPct: 39, codexCriticalQuotaPct: 19, codexFallbackModel: 'fallback-test',
    codexFallbackEffort: 'medium', agyLowQuotaPct: 33, agyFallbackSubagentModel: 'pro',
  });
  assert.deepEqual(result.gateway, {
    dataDir: custom, agyAccount: 'work', approvalThreshold: 30, projectCount: 0, pendingApprovalCount: 0,
  });
  assert.equal(createStore(custom).getThreshold('work'), 30);
  assert.equal(createStore(custom).getThreshold('default'), 25);
  assert.equal(fs.existsSync(gatewayDir), false);

  const text = run(['config', '--get', '--gateway-data-dir', custom, '--agy-account', 'work'], env);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^Codex:.*codex-test.*\nAGY:.*pro\nGateway:.*AGY account: work.*30%/);

  const rejected = run(['config', '--model', 'unsaved', '--gateway-threshold', '101'], env);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /--gateway-threshold expects/);
  assert.deepEqual(createStateStore(pluginDir).getConfig(), result.plugin);
});

test('interactive config delegates to the bridge menu', async (t) => {
  const { env, pluginDir } = fixture(t);
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdin.isTTY = stdout.isTTY = true;
  let output = '';
  stdout.on('data', (chunk) => { output += chunk; });

  const result = main(['config'], { env: { ...env, TERM: 'dumb' }, stdin, stdout, stderr });
  stdin.end('1\nmenu-model\n0\n');
  assert.equal(await result, 0, stderr.read()?.toString());
  assert.match(output, /Quota Policy/);
  assert.equal(createStateStore(pluginDir).getConfig().selectedModel, 'menu-model');
});

test('watch appends gateway activity to a bridge snapshot when present', (t) => {
  const { env, pluginDir, gatewayDir } = fixture(t);
  createStateStore(pluginDir).upsertActiveJob({ jobId: 'ide-job', status: 'running' });
  const args = ['watch', '--once', '--no-quota'];
  const empty = run(args, env);
  assert.equal(empty.status, 0, empty.stderr);
  assert.doesNotMatch(empty.stdout, /GATEWAY/);

  const custom = `${gatewayDir} work`;
  writeJson(path.join(custom, 'projects', 'demo.json'), { id: 'demo' });
  const projectsOnly = run([...args, '--gateway-data-dir', custom], env);
  assert.equal(projectsOnly.status, 0, projectsOnly.stderr);
  assert.match(projectsOnly.stdout, /Projects: 1 \u00b7 Pending AGY approvals: 0 \u00b7 Pending worktrees: 0/);
  assert.doesNotMatch(projectsOnly.stdout, /Task IDs/);

  const store = createStore(custom);
  store.putTask({ id: pendingId, status: 'awaiting_approval', account: 'work' });
  const worktreeId = 'T-0000000000000002';
  store.putTask({ id: worktreeId, status: 'completed', account: 'work', worktreeStatus: 'pending_review' });
  const populated = run([...args, `--gateway-data-dir=${custom}`], env);
  assert.equal(populated.status, 0, populated.stderr);
  assert.match(populated.stdout, /\[CODEX\] ide-job/);
  assert.match(populated.stdout, new RegExp(`GATEWAY\\n  Projects: 1 \u00b7 Pending AGY approvals: 1 \u00b7 Pending worktrees: 1\\n  Task IDs: ${pendingId}\\n  Worktree task IDs: ${worktreeId}\\n`));

  const json = run([...args, '--json', '--gateway-data-dir', custom], env);
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout).gateway, {
    dataDir: custom, projectCount: 1, pendingApprovalCount: 1, pendingTaskIds: [pendingId],
    pendingWorktreeCount: 1, pendingWorktreeTaskIds: [worktreeId],
  });

  const config = run(['config', '--get', '--json', '--gateway-data-dir', custom], env);
  assert.equal(config.status, 0, config.stderr);
  assert.deepEqual(JSON.parse(config.stdout).gateway, {
    dataDir: custom, agyAccount: 'default', approvalThreshold: 25, projectCount: 1, pendingApprovalCount: 1,
  });
});

test('interactive watch refreshes Gateway approvals and preserves the bridge terminal controls', { timeout: 5000 }, async (t) => {
  const { env, gatewayDir } = fixture(t);
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdin.isTTY = stdout.isTTY = true;
  const result = main(['watch', '--interval', '20', '--no-quota'], { env: { ...env, TERM: 'xterm' }, stdin, stdout, stderr });
  t.after(async () => { stdin.end(); await result; });

  const [first] = await once(stdout, 'data', { signal: t.signal });
  assert.match(first.toString(), /^\x1b\[H\x1b\[2J/);
  assert.doesNotMatch(first.toString(), /GATEWAY/);

  createStore(gatewayDir).putTask({ id: pendingId, status: 'awaiting_approval', account: 'default' });
  const [refreshed] = await once(stdout, 'data', { signal: t.signal });
  assert.match(refreshed.toString(), /\[q\] Quit/);
  assert.match(refreshed.toString(), /GATEWAY\n  Projects: 0 \u00b7 Pending AGY approvals: 1/);

  stdin.write('q');
  assert.equal(await result, 0, stderr.read()?.toString());
});

test('gateway delegates help, arguments, and exit status to its CLI', (t) => {
  const { env, gatewayDir } = fixture(t);
  const help = run(['gateway', '--help'], env);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage: gemini-gateway/);

  const threshold = run(['gateway', 'threshold', '30', '--data-dir', gatewayDir, '--agy-account', 'work'], env);
  assert.equal(threshold.status, 0, threshold.stderr);
  assert.equal(createStore(gatewayDir).getThreshold('work'), 30);
  const invalid = run(['gateway', 'unknown', '--data-dir', gatewayDir], env);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Unknown command or invalid arguments/);
});

test('agy-mcp delegates the Stdio session to the AGY worker', async (t) => {
  const client = new Client({ name: 'unified-cli-test', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'agy-mcp'] }));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(), ['agy_quota', 'agy_review']);
});

test('unified CLI has a Node shebang and no decorative emoji or console logging', () => {
  const source = fs.readFileSync(cli, 'utf8');
  assert.match(source, /^#!\/usr\/bin\/env node\r?\n/);
  assert.doesNotMatch(source, /[\p{Extended_Pictographic}\p{Regional_Indicator}\u200d\ufe0e\ufe0f\u20e3]/u);
  assert.doesNotMatch(source, /\bconsole\.log\s*\(/);
});
