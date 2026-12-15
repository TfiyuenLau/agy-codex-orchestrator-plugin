import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { main } from '../../packages/cli/index.mjs';
import { createStateStore } from '../state-store.mjs';

const cli = fileURLToPath(new URL('../../packages/cli/index.mjs', import.meta.url));

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-wait-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStateStore(dir);
  store.ensureDirs();
  assert.equal(store.getJobStatePath('test'), path.join(dir, 'jobs', 'test.json'));
  return store;
}

test('wait returns the receipt immediately for every terminal status', async (t) => {
  const store = fixture(t);
  for (const status of ['succeeded', 'failed', 'rate_limited', 'blocked', 'canceled', 'login_required', 'captcha_required']) {
    const receipt = { summary: 'Finished work' };
    store.writeJobState('test', { status, receipt });
    let output = '';
    const code = await main(['wait', 'test', '--timeout', '0', '--json'], {
      env: { PLUGIN_DATA: store.dataDir },
      stdout: { write(chunk) { output += chunk; } },
    });
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(output), { jobId: 'test', status, receipt });
  }
});

test('wait wakes on atomic replacement before the first poll or deadline', async (t) => {
  const store = fixture(t);
  store.writeJobState('test', { status: 'running' });
  let output = '';
  const waiting = main(['wait', 'test', '--data-dir', store.dataDir, '--interval', '30000', '--timeout', '10'], {
    stdout: { write(chunk) { output += chunk; } },
  });
  const start = Date.now();
  store.writeJobState('test', { status: 'succeeded', receipt: { summary: 'All done' } });
  assert.equal(await waiting, 0);
  assert.ok(Date.now() - start < 9000);
  assert.match(output, /test.*succeeded.*All done/);
});

test('wait polls for a new job when filesystem watching is unavailable', async (t) => {
  const store = fixture(t);
  t.mock.method(fs, 'watch', () => { throw new Error('watch unavailable'); });
  const waiting = main(['wait', 'test', '--data-dir', store.dataDir, '--interval', '20', '--timeout', '5'], {
    stdout: { write() {} },
  });
  const start = Date.now();
  store.writeJobState('test', { status: 'blocked' });
  assert.equal(await waiting, 0);
  assert.ok(Date.now() - start < 4000);
});

test('wait exits 124 with current progress when the deadline precedes polling', (t) => {
  const store = fixture(t);
  store.writeJobState('test', {
    status: 'running', phase: 'verify', liveActivity: 'Checking', startedAtMs: Date.now() - 5000,
  });
  const result = spawnSync(process.execPath, [
    cli, 'wait', 'test', '--data-dir', store.dataDir, '--timeout', '0.1', '--interval', '30000', '--json',
  ], { encoding: 'utf8', timeout: 10000, windowsHide: true });
  assert.equal(result.status, 124, result.stderr);
  const { elapsedSec, ...progress } = JSON.parse(result.stdout);
  assert.ok(elapsedSec >= 5);
  assert.deepEqual(progress, { jobId: 'test', status: 'running', phase: 'verify', liveActivity: 'Checking' });
});
