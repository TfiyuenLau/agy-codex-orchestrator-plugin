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
import { main } from '../../packages/cli/index.mjs';
import { createStateStore } from '../state-store.mjs';

const cli = fileURLToPath(new URL('../../packages/cli/index.mjs', import.meta.url));
const bridgeCli = fileURLToPath(new URL('../cli.mjs', import.meta.url));

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-orch-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const pluginDir = path.join(home, 'plugin data');
  const env = { ...process.env, HOME: home, USERPROFILE: home, PLUGIN_DATA: pluginDir, CODEX_TEST_OFFLINE: '1' };
  return { pluginDir, env };
}

function run(args, env = process.env, entry = cli) {
  return spawnSync(process.execPath, [entry, ...args], { windowsHide: true, encoding: 'utf8', timeout: 10_000, env });
}

test('unified help lists all subcommands and the alias', () => {
  for (const args of [[], ['--help'], ['-h']]) {
    const result = run(args);
    assert.equal(result.status, 0, result.stderr);
    for (const command of ['config', 'watch', 'wait', 'web', 'plugin', 'agy-mcp']) {
      assert.match(result.stdout, new RegExp(`^  ${command}\\s`, 'm'));
    }
    assert.match(result.stdout, /codex-orch is an alias/);
  }
});

test('config reads plugin settings and persists the routing profile', (t) => {
  const { env, pluginDir } = fixture(t);
  const initial = run(['config', '--get', '--json'], env);
  assert.equal(initial.status, 0, initial.stderr);
  const legacy = run(['config', '--get', '--json'], env, bridgeCli);
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.deepEqual(JSON.parse(initial.stdout), { plugin: JSON.parse(legacy.stdout) });
  assert.equal(fs.existsSync(pluginDir), false);

  const updated = run(['config', '--json', '--profile', 'quality'], env);
  assert.equal(updated.status, 0, updated.stderr);
  const result = JSON.parse(updated.stdout);
  assert.deepEqual(result.plugin, createStateStore(pluginDir).getConfig());
  assert.equal(result.plugin.routingProfile, 'quality');
  const text = run(['config', '--get'], env);
  assert.equal(text.status, 0, text.stderr);
  assert.equal(text.stdout, 'Routing: quality\n');

  const rejected = run(['config', '--profile', 'invalid'], env);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /--profile expects/);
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
  stdin.end('1\nsaver\n0\n');
  assert.equal(await result, 0, stderr.read()?.toString());
  assert.match(output, /Routing profile/);
  assert.equal(createStateStore(pluginDir).getConfig().routingProfile, 'saver');
});

test('watch --once reports active bridge jobs in text and JSON', (t) => {
  const { env, pluginDir } = fixture(t);
  createStateStore(pluginDir).upsertActiveJob({ jobId: 'ide-job', status: 'running' });
  const args = ['watch', '--once', '--no-quota'];
  const snapshot = run(args, env);
  assert.equal(snapshot.status, 0, snapshot.stderr);
  assert.match(snapshot.stdout, /\[CODEX\] ide-job/);

  const json = run([...args, '--json'], env);
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout).activeJobs.map(job => job.jobId), ['ide-job']);
});

test('interactive watch refreshes jobs and preserves terminal controls', { timeout: 5000 }, async (t) => {
  const { env, pluginDir } = fixture(t);
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdin.isTTY = stdout.isTTY = true;
  const result = main(['watch', '--interval', '20', '--no-quota'], { env: { ...env, TERM: 'xterm' }, stdin, stdout, stderr });
  t.after(async () => { stdin.end(); await result; });

  const [first] = await once(stdout, 'data', { signal: t.signal });
  assert.match(first.toString(), /^\x1b\[H\x1b\[2J/);
  assert.doesNotMatch(first.toString(), /ide-job/);

  createStateStore(pluginDir).upsertActiveJob({ jobId: 'ide-job', status: 'running' });
  const [refreshed] = await once(stdout, 'data', { signal: t.signal });
  assert.match(refreshed.toString(), /\[q\] Quit/);
  assert.match(refreshed.toString(), /ide-job/);

  stdin.write('q');
  assert.equal(await result, 0, stderr.read()?.toString());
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
