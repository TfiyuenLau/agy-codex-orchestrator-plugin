import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { createWebSessionStore, formatSessionTitle, packReadOnlyContext } from '../session-store.mjs';
import { isWslEnvironment, rankGeminiWebModelOption, resolveBrowserLaunchPlan } from '../browser-driver.mjs';
import { createGeminiWebMcpServer } from '../server.mjs';

const require = createRequire(new URL('../../../bridge/package.json', import.meta.url));
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const args = { conversationId: 'one', scopeKey: 'api', requirementTitle: 'Review API', objective: 'Find bugs' };
const url = 'https://gemini.google.com/app/abc';

function temp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-web-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

async function connect(t, dataDir, driver) {
  const server = createGeminiWebMcpServer({ dataDir, driver, maxWaitSec: 2 });
  const client = new Client({ name: 'offline', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => { await client.close(); await server.close(); });
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(),
    ['gemini_web_collect', 'gemini_web_dispatch', 'gemini_web_login', 'gemini_web_sessions']);
  return async (tool, input = {}) => {
    const value = await client.callTool({ name: 'gemini_web_' + tool, arguments: input });
    assert.ok(!value.isError, value.content[0].text);
    if (['dispatch', 'collect'].includes(tool)) assert.ok(value.content[0].text.length <= 3500);
    return value.structuredContent;
  };
}

test('session numbers persist and reuse requires both identifiers and a saved URL', t => {
  const dir = temp(t);
  const store = createWebSessionStore(dir);
  assert.equal(store.allocateOrReuseSession(args).title, '[AGY #001] Review API');
  const second = store.allocateOrReuseSession(args);
  assert.equal(second.title, '[AGY #002] Review API');
  store.saveSession(second, url);
  const reopened = createWebSessionStore(dir);
  assert.equal(reopened.allocateOrReuseSession({ ...args, requirementTitle: 'Changed' }).url, url);
  assert.equal(reopened.allocateOrReuseSession({ ...args, scopeKey: 'ui' }).taskNumber, 3);
  assert.equal(reopened.allocateOrReuseSession({ ...args, conversationId: 'two' }).taskNumber, 4);
  assert.equal(formatSessionTitle(12, '\n<>  ' + 'x'.repeat(60)), '[AGY #012] ' + 'x'.repeat(48));
  assert.throws(() => store.readJobState('../escape'));
});

test('workspace paths, secrets, binary files and byte budgets', t => {
  const dir = temp(t);
  for (const name of ['../escape', 'a\\..\\escape', '/etc/passwd', 'C:\\outside', '\\\\server\\file']) {
    assert.throws(() => packReadOnlyContext(dir, [name]), /workspace-relative/);
  }
  const files = ['.git/config', '.env.local', '.ssh/id_rsa', '.aws/config', 'secrets.js', 'private.key', 'cert.pem'];
  for (const name of files) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), 'excluded');
  }
  fs.writeFileSync(path.join(dir, 'binary'), 'excluded\0');
  fs.writeFileSync(path.join(dir, 'large'), 'excluded' + 'x'.repeat(32768));
  fs.writeFileSync(path.join(dir, 'source'), [
    'visible', 'Bearer hidden', 'sk-hidden ghp_hidden AIzahidden', 'API_KEY=hidden',
    'DB_PASSWORD="hidden text"', 'AUTH_TOKEN=hidden', 'MY_SECRET=hidden',
    '-----BEGIN PRIVATE KEY-----', 'hidden', '-----END PRIVATE KEY-----',
  ].join('\n'));
  const packed = packReadOnlyContext(dir, [...files, 'binary', 'large', 'source']);
  assert.match(packed, /visible/);
  assert.doesNotMatch(packed, /excluded|hidden/);
  assert.equal(packed.match(/\[redacted\]/g).length, 9);
  fs.writeFileSync(path.join(dir, 'medium'), 'é'.repeat(15000));
  const limited = packReadOnlyContext(dir, Array(3).fill('medium'));
  assert.ok(Buffer.byteLength(limited) >= 60000 && Buffer.byteLength(limited) <= 65536);
});

test('MCP login, heartbeat, durable report, collection, reuse and sessions', async t => {
  const dir = temp(t);
  const calls = [];
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const call = await connect(t, dir, {
    login: async ({ timeoutMs }) => ({ status: 'logged_in', timeoutMs }),
    runPrompt: async input => { calls.push(input); return pending; },
  });
  assert.equal((await call('login', { timeoutSec: 4 })).timeoutMs, 4000);
  fs.writeFileSync(path.join(dir, 'notes'), 'useful\nAPI_KEY=hidden');
  const job = await call('dispatch', { ...args, cwd: dir, contextFiles: ['notes'], model: 'Pro' });
  const jobFile = path.join(dir, 'jobs', job.jobId + '.json');
  const state = () => JSON.parse(fs.readFileSync(jobFile, 'utf8'));
  assert.equal(state().status, 'running');
  assert.equal((await call('collect', { jobId: job.jobId, waitSec: 0 })).heartbeat, true);
  assert.match(calls[0].prompt, /useful/);
  assert.doesNotMatch(calls[0].prompt, /hidden/);
  assert.equal(calls[0].model, 'Pro');
  const response = '# Review\n' + '"\n'.repeat(3000);
  finish({ status: 'succeeded', response, url, renamed: false });
  const done = await call('collect', { jobId: job.jobId });
  assert.equal(done.status, 'succeeded');
  assert.ok(done.summary.startsWith('# Review') && done.summary.length > 1000 && done.summary.length <= 3500);
  assert.equal(state().status, 'succeeded');
  assert.ok(state().finishedAt);
  assert.equal(done.reportPath, path.join(dir, 'runs', job.jobId + '.md'));
  assert.equal(fs.readFileSync(done.reportPath, 'utf8'), response);
  const next = await call('dispatch', { ...args, waitSec: 1 });
  assert.equal(next.status, 'succeeded');
  assert.equal(calls[1].url, url);
  assert.equal(calls[1].title, '[AGY #001] Review API');
  assert.equal((await call('sessions', { conversationId: 'one', limit: 1 })).sessions[0].url, url);
  assert.deepEqual((await call('sessions', { conversationId: 'two' })).sessions, []);
});

for (const status of ['login_required', 'captcha_required', 'failed']) {
  test('persists ' + status + ' without retrying', async t => {
    const dir = temp(t);
    let attempts = 0;
    const call = await connect(t, dir, { runPrompt: async () => {
      attempts++;
      if (status === 'failed') throw new Error('browser closed');
      return { status, message: 'Manual action required' };
    } });
    const job = await call('dispatch', { ...args, waitSec: 1 });
    assert.equal(job.status, status);
    assert.equal((await call('collect', { jobId: job.jobId })).status, status);
    assert.equal(createWebSessionStore(dir).readJobState(job.jobId).status, status);
    assert.equal(attempts, 1);
  });
}

test('model ranking prefers the highest unlocked tier', () => {
  const choices = ['Fast', 'Flash', 'Pro', 'Thinking', 'Gemini 3 Neon High Thinking',
    'Gemini 4 Neon High Thinking', 'Upgrade to Ultra', 'Ultra (locked)'];
  const best = labels => labels.slice().sort((a, b) => rankGeminiWebModelOption(b) - rankGeminiWebModelOption(a))[0];
  assert.equal(best(choices), 'Gemini 4 Neon High Thinking');
  assert.equal(best([...choices, 'Ultra']), 'Ultra');
  assert.equal(rankGeminiWebModelOption('Ultra', { disabled: true }), -1);
  for (const label of ['Upgrade to Ultra', 'Get Ultra', 'Subscribe', 'Unlock Carbon', 'Locked']) {
    assert.equal(rankGeminiWebModelOption(label), -1);
  }
  for (const label of ['Carbon', 'Deep Think', 'Ultra']) assert.ok(rankGeminiWebModelOption(label) >= 300);
  for (const label of ['Pro', 'Thinking', 'Neon']) assert.ok(rankGeminiWebModelOption(label) >= 200);
  for (const label of ['Flash', 'Fast', 'Hydrogen']) assert.ok(rankGeminiWebModelOption(label) >= 100);
  assert.equal(rankGeminiWebModelOption('Experimental'), 10);
});

test('MCP defaults to grounding and persists the actual model and search preference', async t => {
  const dir = temp(t);
  const selectedModel = 'Gemini 4 Neon High Thinking';
  const calls = [];
  const call = await connect(t, dir, { runPrompt: async input => {
    calls.push(input);
    return { status: 'succeeded', response: 'Review', selectedModel, url };
  } });
  const hint = 'Use live web search / Google Search grounding when up-to-date facts, docs, or versions are needed, and cite sources.';
  for (const settings of [{}, { webSearch: false }, { webSearch: true }]) {
    const enabled = settings.webSearch !== false;
    const job = await call('dispatch', { ...args, ...settings, waitSec: 1 });
    assert.equal(calls.at(-1).webSearch, enabled);
    assert.equal(calls.at(-1).prompt, args.objective + (enabled ? '\n\n' + hint : ''));
    const state = createWebSessionStore(dir).readJobState(job.jobId);
    for (const value of [job, state, await call('collect', { jobId: job.jobId })]) {
      assert.equal(value.selectedModel, selectedModel);
      assert.equal(value.webSearch, enabled);
    }
  }
});

const profileDir = '/mnt/c/profile';
const wsl = { platform: 'linux', procVersion: 'Linux Microsoft', profileDir, env: {} };

test('WSL detection checks the platform, environment and kernel', () => {
  assert.equal(isWslEnvironment(wsl), true);
  assert.equal(isWslEnvironment({ ...wsl, platform: 'win32' }), false);
  assert.equal(isWslEnvironment({ ...wsl, procVersion: 'Linux' }), false);
  for (const key of ['WSL_DISTRO_NAME', 'WSL_INTEROP']) {
    assert.equal(isWslEnvironment({ ...wsl, procVersion: '', env: { [key]: 'yes' } }), true);
  }
});

test('WSLg prefers a native browser with a display', () => {
  assert.deepEqual(resolveBrowserLaunchPlan({ ...wsl, env: { WAYLAND_DISPLAY: 'wayland-0' }, existsSync: () => true }),
    { mode: 'persistent', executablePath: '/usr/bin/google-chrome', profileDir, wsl: true });
});

test('WSL without a display uses Windows Chrome and converts its profile path', () => {
  const executablePath = '/mnt/c/Program Files/Google/Chrome/Application/chrome.exe';
  const windowsProfileDir = 'C:\\profile';
  const plan = resolveBrowserLaunchPlan({ ...wsl, existsSync: file => file === executablePath,
    wslPathToWin: dir => { assert.equal(dir, profileDir); return windowsProfileDir; } });
  assert.deepEqual(plan, { mode: 'wsl-win-cdp', executablePath, windowsProfileDir, profileDir, wsl: true });
});

test('explicit CDP attachment bypasses discovery and missing browsers give WSL guidance', () => {
  const cdpUrl = 'http://127.0.0.1:9222';
  assert.deepEqual(resolveBrowserLaunchPlan({ ...wsl, env: { GEMINI_WEB_CDP_URL: cdpUrl }, existsSync: assert.fail }),
    { mode: 'cdp-attach', cdpUrl });
  const plan = resolveBrowserLaunchPlan({ ...wsl, existsSync: () => false });
  assert.equal(plan.mode, 'unavailable');
  assert.equal(plan.wsl, true);
  assert.match(plan.reason, /GEMINI_WEB_CDP_URL/);
});
