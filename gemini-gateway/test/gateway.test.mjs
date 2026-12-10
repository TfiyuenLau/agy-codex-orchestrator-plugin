import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createApp } from '../server.mjs';
import { createStore, readProjectFiles } from '../store.mjs';
import { createTasks } from '../tasks.mjs';
import { runCodexReview, WorkerError } from '../workers.mjs';
import { bridgeEntry } from '../paths.mjs';
import { acquireLock, startCloudflared } from '../cli.mjs';
import { createOAuth } from '../oauth.mjs';

const cliPath = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const cli = (dataDir, ...args) => execFileSync(process.execPath, [cliPath, '--data-dir', dataDir, ...args], { encoding: 'utf8' });

function fixture(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-gateway-test-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const repo = path.join(folder, 'project');
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '-q', repo]);
  fs.writeFileSync(path.join(repo, 'source.txt'), 'A private source line that must not be quoted.\n');
  fs.writeFileSync(path.join(repo, '.env'), 'UNREGISTERED=private');
  execFileSync('git', ['-C', repo, 'add', '--', 'source.txt', '.env']);
  const dataDir = path.join(folder, 'gateway');
  const store = createStore(dataDir);
  assert.throws(() => store.registerProject('test', repo, ['.env']), /project-relative paths/);
  store.registerProject('test', repo, ['source.txt']);
  const calls = [];
  const workers = {
    async codex(task, files) {
      calls.push([task.worker, files.map(({ name }) => name)]);
      if (task.objective === 'limit') throw new WorkerError('rate_limited', '2027-01-01T00:00:00.000Z');
      return `Review complete.\n${files[0].text}\nfile:///a/private/path`;
    },
    async agy(task, files) {
      calls.push([task.worker, files.map(({ name }) => name)]);
      return 'AGY review complete.';
    },
    async agyQuota() { return { weeklyRemainingPct: 21, fiveHourRemainingPct: 60 }; },
    async codexQuota() { return { quota: { weeklyRemainingPct: 72 } }; },
  };
  return { folder, repo, dataDir, store, workers, calls };
}

const input = { projectId: 'test', requestId: 'request-1', targetFiles: ['source.txt'], objective: 'Review the registered file' };

test('defaults to Codex, deduplicates submissions, scopes lookup, and restores sanitized results', async (t) => {
  const { store, workers, calls } = fixture(t);
  const tasks = createTasks({ store, workers, account: 'default' });
  assert.throws(() => tasks.submit({ ...input, targetFiles: ['.env'] }), /registered/);
  const first = tasks.submit(input);
  assert.equal(tasks.submit(input).taskId, first.taskId);
  assert.throws(() => tasks.submit({ ...input, worker: 'agy' }), /already used/);
  await tasks.drained();
  const restarted = createTasks({ store, workers, account: 'default' });
  const response = restarted.status('test', first.taskId);
  assert.equal(response.status, 'completed');
  assert.equal(response.summary, 'Review complete.\n\n[link omitted]');
  assert.throws(() => restarted.status('other', first.taskId), /Task not found/);
  assert.deepEqual(calls, [['codex', ['source.txt']]]);
  const throttled = restarted.submit({ ...input, requestId: 'request-2', objective: 'limit' });
  await restarted.drained();
  assert.equal(restarted.status('test', throttled.taskId).resetAt, '2027-01-01T00:00:00.000Z');
  assert.equal(calls.filter(([worker]) => worker === 'agy').length, 0);
});

test('requires local approval at the configured threshold, per account, and never dispatches on exhaustion', async (t) => {
  const { store, workers, calls } = fixture(t);
  store.setThreshold('default', 21);
  store.setThreshold('another', 10);
  const tasks = createTasks({ store, workers, account: 'default' });
  const task = tasks.submit({ ...input, worker: 'agy' });
  await tasks.drained();
  assert.equal(tasks.status('test', task.taskId).status, 'awaiting_approval');
  assert.throws(() => store.approve(task.taskId, 'another'), /AGY account/);
  assert.equal(calls.length, 0);
  store.approve(task.taskId, 'default');
  tasks.processApprovals();
  tasks.processApprovals();
  await tasks.drained();
  assert.equal(tasks.status('test', task.taskId).status, 'completed');
  assert.deepEqual(calls, [['agy', ['source.txt']]]);
  workers.agyQuota = async () => ({ weeklyRemainingPct: 21, fiveHourRemainingPct: 0, fiveHourResetsInSec: 30 });
  const blocked = tasks.submit({ ...input, requestId: 'request-exhausted', worker: 'agy' });
  await tasks.drained();
  assert.match(tasks.status('test', blocked.taskId).approvalReason, /five-hour quota is 0%/);
  store.approve(blocked.taskId, 'default');
  tasks.processApprovals();
  await tasks.drained();
  const result = tasks.status('test', blocked.taskId);
  assert.equal(result.status, 'rate_limited');
  assert.ok(Date.parse(result.resetAt) > Date.now());
  assert.equal(calls.length, 1);
});

test('requires OAuth with PKCE and exposes only gateway tools over HTTP', async (t) => {
  const { store, workers } = fixture(t);
  const tasks = createTasks({ store, workers, account: 'default' });
  const origin = 'https://gateway.example';
  const resource = `${origin}/mcp`;
  const pairingCode = 'local-only-test-code';
  const app = createApp({ publicUrl: origin, pairingCode, tasks });
  const listener = app.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  t.after(() => { listener.closeAllConnections(); listener.close(); });
  const base = `http://127.0.0.1:${listener.address().port}`;
  const unauthenticated = await fetch(`${base}/mcp`);
  assert.equal(unauthenticated.status, 401);
  assert.match(unauthenticated.headers.get('www-authenticate'), /oauth-protected-resource\/mcp/);
  const { resource: discovered } = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.equal(discovered, resource);
  const { resource: rootDiscovered } = await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json();
  assert.equal(rootDiscovered, resource);
  const redirect = 'https://oauth-redirect.googleusercontent.com/r/test';
  const register = (uri) => fetch(`${base}/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [uri], token_endpoint_auth_method: 'none' }),
  });
  assert.equal((await register('https://untrusted.example/r/test')).status, 400);
  const registration = await register(redirect);
  assert.equal(registration.status, 201);
  const { client_id } = await registration.json();
  const verifier = 'A'.repeat(64);
  const state = 'test-state&"<>';
  const authorization = new URLSearchParams({
    client_id, redirect_uri: redirect, response_type: 'code', code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), state, resource,
  });
  const consent = await fetch(`${base}/authorize?${authorization}`);
  assert.equal(consent.status, 200);
  assert.equal(consent.headers.get('content-security-policy'),
    "default-src 'none'; form-action 'self'; frame-ancestors 'none'");
  const request = (await consent.text()).match(/name="request" value="([^"]+)"/)[1];
  const pair = (code) => fetch(`${base}/pair`, {
    method: 'POST', redirect: 'manual', body: new URLSearchParams({ request, code }),
  });
  assert.equal((await pair('invalid')).status, 403);
  const approving = await pair(pairingCode);
  assert.equal(approving.status, 200);
  assert.equal(approving.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(approving.headers.get('location'), null);
  assert.equal(approving.headers.get('cache-control'), 'no-store');
  assert.equal(approving.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(approving.headers.get('content-security-policy'), "default-src 'none'; frame-ancestors 'none'");
  const handoff = await approving.text();
  const refreshTarget = handoff.match(/<meta http-equiv="refresh" content="0;url=([^"]+)">/)?.[1];
  const linkTarget = handoff.match(/<a href="([^"]+)">Continue to Gemini<\/a>/)?.[1];
  assert.ok(refreshTarget);
  assert.equal(linkTarget, refreshTarget);
  const redirectUrl = new URL(refreshTarget.replaceAll('&amp;', '&'));
  const code = redirectUrl.searchParams.get('code');
  assert.ok(code);
  assert.equal(redirectUrl.searchParams.get('state'), state);
  assert.equal(refreshTarget, `${redirect}?code=${code}&amp;state=${encodeURIComponent(state)}`);
  assert.equal(app.locals.pairingOpen(), true);
  assert.equal((await pair(pairingCode)).status, 403);
  assert.equal((await register(redirect)).status, 201);
  const token = (params) => fetch(`${base}/token`, { method: 'POST', body: new URLSearchParams({ client_id, ...params }) });
  const grant = { grant_type: 'authorization_code', code, redirect_uri: redirect, resource };
  assert.equal((await token({ ...grant, code_verifier: 'B'.repeat(64) })).status, 400);
  assert.equal((await token({ ...grant, redirect_uri: redirect + '-other', code_verifier: verifier })).status, 400);
  assert.equal(app.locals.pairingOpen(), true);
  delete grant.redirect_uri;
  const exchange = await token({ ...grant, code_verifier: verifier });
  assert.equal(exchange.status, 200);
  assert.ok(!app.locals.pairingOpen());
  const closedRegistration = await register(redirect);
  assert.equal(closedRegistration.status, 400);
  assert.match((await closedRegistration.json()).error_description, /Registration is closed/);
  const { access_token, refresh_token } = await exchange.json();
  assert.equal((await token({ ...grant, code_verifier: verifier })).status, 400);
  const client = new Client({ name: 'gateway-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${access_token}` } },
  }));
  t.after(() => client.close());
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(), [
    'gateway_ping', 'gateway_task_status', 'project_context', 'quota_status', 'submit_task', 'task_status',
  ]);
  assert.equal((await client.callTool({ name: 'gateway_ping' })).structuredContent.message, 'Gemini Gateway is connected.');
  const context = await client.callTool({ name: 'project_context', arguments: { projectId: 'test' } });
  assert.deepEqual(context.structuredContent.projects, [{ projectId: 'test', targetFiles: ['source.txt'] }]);
  const queued = await client.callTool({ name: 'submit_task', arguments: input });
  await tasks.drained();
  const status = await client.callTool({
    name: 'gateway_task_status', arguments: { projectId: 'test', taskId: queued.structuredContent.taskId },
  });
  assert.equal(status.structuredContent.status, 'completed');
  const refresh = await token({ grant_type: 'refresh_token', refresh_token, resource });
  assert.equal(refresh.status, 200);
  const rotated = await refresh.json();
  assert.equal((await token({ grant_type: 'refresh_token', refresh_token, resource })).status, 400);
  assert.equal((await token({ grant_type: 'refresh_token', refresh_token: rotated.refresh_token, resource })).status, 400);
  assert.equal((await fetch(`${base}/mcp`, { headers: { Authorization: `Bearer ${rotated.access_token}` } })).status, 401);
});

test('opens the same private bridge using a separate state directory', async (t) => {
  const { folder } = fixture(t);
  const clients = [new Client({ name: 'agy-host-test', version: '1' }), new Client({ name: 'gateway-test', version: '1' })];
  t.after(() => Promise.all(clients.map((client) => client.close())));
  for (const [index, client] of clients.entries()) {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [bridgeEntry, '--data-dir', path.join(folder, `state-${index}`)],
      env: { CODEX_TEST_OFFLINE: '1' },
    }));
    assert.ok((await client.listTools()).tools.some(({ name }) => name === 'codex_review'));
    assert.ok(fs.statSync(path.join(folder, `state-${index}`)).isDirectory());
  }
});

test('issuer-bound clients and rotating grant families survive restart with a sliding 14-day expiry', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-auth-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const issuer = 'https://stable.example';
  const redirectUri = 'https://oauth-redirect.googleusercontent.com/r/paired';
  const start = (origin = issuer, rePair = false) => createOAuth({ dataDir, resource: new URL('/mcp', origin), pairingCode: '1234', rePair });
  const client = { client_id: 'client-1', redirect_uris: [redirectUri] };
  async function grant(auth) {
    auth.provider.clientsStore.registerClient(client);
    let html;
    const response = { set() {}, type() { return this; }, send(page) { html = page; } };
    await auth.provider.authorize(client, { redirectUri, codeChallenge: 'challenge' }, response);
    const request = html.match(/name="request" value="([^"]+)"/)[1];
    const code = new URL(auth.pair(request, '1234')).searchParams.get('code');
    return auth.provider.exchangeAuthorizationCode(client, code);
  }
  const now = Date.now();
  let time = now;
  t.mock.method(Date, 'now', () => time);
  const first = await grant(start());
  let auth = start();
  assert.equal(Boolean(auth.pairingOpen()), false);
  assert.deepEqual(auth.provider.clientsStore.getClient(client.client_id), client);
  const other = start('https://other.example');
  assert.ok(other.pairingOpen());
  assert.equal(other.provider.clientsStore.getClient(client.client_id), undefined);
  await assert.rejects(other.provider.exchangeRefreshToken(client, first.refresh_token));
  const independent = await grant(start(issuer, true));
  auth = start();
  time += 13 * 86400_000;
  const next = await auth.provider.exchangeRefreshToken(client, first.refresh_token);
  time += 2 * 86400_000;
  auth = start();
  const newest = await auth.provider.exchangeRefreshToken(client, next.refresh_token);
  const [filename] = fs.readdirSync(path.join(dataDir, 'oauth'));
  const file = path.join(dataDir, 'oauth', filename);
  const state = fs.readFileSync(file, 'utf8');
  for (const secret of [first.refresh_token, next.refresh_token, newest.refresh_token, newest.access_token]) {
    assert.equal(state.includes(secret), false);
  }
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  await assert.rejects(auth.provider.exchangeRefreshToken(client, first.refresh_token), /replay/);
  await assert.rejects(auth.provider.verifyAccessToken(newest.access_token));
  await assert.rejects(start().provider.exchangeRefreshToken(client, newest.refresh_token));
  await assert.rejects(start().provider.exchangeRefreshToken(client, independent.refresh_token), /expired/);
  assert.ok(start().pairingOpen());
});

test('replay revokes only the family that presented the spent token', async () => {
  const auth = createOAuth({ resource: new URL('https://example.test/mcp'), pairingCode: 'first',
    pairingUpdate: () => update });
  let update;
  const client = { client_id: 'family-test', redirect_uris: ['https://oauth-redirect.googleusercontent.com/r/id'] };
  auth.provider.clientsStore.registerClient(client);
  const issue = async (code) => {
    let page;
    await auth.provider.authorize(client, { redirectUri: client.redirect_uris[0] }, {
      set() {}, type() { return this; }, send(text) { page = text; },
    });
    const url = auth.pair(page.match(/name="request" value="([^"]+)"/)[1], code);
    return auth.provider.exchangeAuthorizationCode(client, new URL(url).searchParams.get('code'));
  };
  const first = await issue('first');
  update = { digest: createHash('sha256').update('second').digest('hex'), expiresAt: Date.now() + 600_000 };
  const second = await issue('second');
  const rotated = await auth.provider.exchangeRefreshToken(client, first.refresh_token);
  await assert.rejects(auth.provider.exchangeRefreshToken(client, first.refresh_token), /replay/);
  await assert.rejects(auth.provider.verifyAccessToken(rotated.access_token));
  assert.ok(await auth.provider.verifyAccessToken(second.access_token));
});

test('normalizes Windows paths, previews tracked globs, and rejects oversize submissions before queueing', async (t) => {
  const { repo, dataDir, store, workers, calls } = fixture(t);
  const folder = path.join(repo, 'bridge', 'driver');
  fs.mkdirSync(folder, { recursive: true });
  for (const name of ['a.mjs', 'b.mjs', 'untracked.mjs']) fs.writeFileSync(path.join(folder, name), 'x'.repeat(32_001));
  execFileSync('git', ['-C', repo, 'add', 'bridge/driver/a.mjs', 'bridge/driver/b.mjs']);
  const added = JSON.parse(cli(dataDir, 'project', 'add', 'test', 'bridge\\**\\*.mjs'));
  assert.deepEqual(added.matchedFiles, ['bridge/driver/a.mjs', 'bridge/driver/b.mjs']);
  assert.equal(added.totalBytes, 64_002 + fs.statSync(path.join(repo, 'source.txt')).size);
  assert.deepEqual(JSON.parse(cli(dataDir, 'project', 'show', 'test')).files, added.files);
  const tasks = createTasks({ store, workers, account: 'default' });
  assert.throws(() => tasks.submit({ ...input, targetFiles: added.matchedFiles }),
    /64002.*64,000.*bridge\/driver\/a\.mjs: 32001.*bridge\/driver\/b\.mjs: 32001/);
  assert.equal(fs.existsSync(path.join(dataDir, 'tasks')), false);
  fs.writeFileSync(path.join(folder, 'a.mjs'), 'a'.repeat(31_999));
  const exact = tasks.submit({ ...input, targetFiles: ['bridge\\driver\\a.mjs', 'bridge/driver/b.mjs'] });
  await tasks.drained();
  assert.equal(tasks.status('test', exact.taskId).status, 'completed');
  assert.deepEqual(calls[0][1], added.matchedFiles);
  const removed = JSON.parse(cli(dataDir, 'project', 'remove', 'test', 'bridge/**/*.mjs'));
  assert.deepEqual(removed.files, ['source.txt']);
  assert.throws(() => store.registerProject('test', repo, ['../*.txt']), /project-relative/);
});

test('checks the identity of the opened file and rejects an ancestor junction', (t) => {
  const { repo, folder, store } = fixture(t);
  const project = store.getProject('test');
  const outside = path.join(folder, 'other');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'source.txt'), 'different file');
  fs.symlinkSync(outside, path.join(repo, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => readProjectFiles({ ...project, files: ['linked/source.txt'] }, ['linked/source.txt']), /location/);
  const open = fs.openSync;
  const file = path.join(repo, 'source.txt');
  t.mock.method(fs, 'openSync', (name, ...args) => open(name === file ? path.join(outside, 'source.txt') : name, ...args));
  const read = t.mock.method(fs, 'readSync');
  assert.throws(() => readProjectFiles(project, ['source.txt']), /location/);
  assert.equal(read.mock.callCount(), 0);
});

test('partial or low five-hour telemetry requires detailed approval, and both healthy windows dispatch', async (t) => {
  const { store, workers, calls, dataDir } = fixture(t);
  const tasks = createTasks({ store, workers, account: 'default' });
  for (const [index, [fiveHourRemainingPct, weeklyRemainingPct, reason]] of [
    [undefined, 99, 'five-hour quota is unavailable'], [95, NaN, 'weekly quota is unavailable'],
    [25, 90, 'five-hour quota is 25%'], [90, 3, 'weekly quota is 3%'],
  ].entries()) {
    workers.agyQuota = async () => ({ fiveHourRemainingPct, weeklyRemainingPct });
    const task = tasks.submit({ ...input, requestId: 'window-' + index, worker: 'agy' });
    const status = await tasks.waitStatus('test', task.taskId);
    assert.equal(status.status, 'awaiting_approval');
    assert.ok(status.approvalReason.includes(reason));
    assert.equal((await tasks.quota()).agy.known, Number.isFinite(fiveHourRemainingPct) && Number.isFinite(weeklyRemainingPct));
  }
  assert.equal(calls.length, 0);
  const [preview] = JSON.parse(cli(dataDir, 'pending'));
  assert.equal(preview.projectId, 'test');
  assert.equal(preview.objective, input.objective);
  assert.deepEqual(preview.files, input.targetFiles);
  assert.equal(preview.agyAccount, 'default');
  assert.ok(preview.approvalReason.includes('Gemini'));
  const approved = cli(dataDir, 'approve', preview.taskId);
  for (const value of [preview.objective, preview.files[0], preview.agyAccount, preview.approvalReason]) assert.ok(approved.includes(value));
  tasks.processApprovals();
  await tasks.drained();
  workers.agyQuota = async () => ({ fiveHourRemainingPct: 26, weeklyRemainingPct: 26 });
  const task = tasks.submit({ ...input, requestId: 'healthy', worker: 'agy' });
  assert.equal((await tasks.waitStatus('test', task.taskId)).status, 'completed');
  assert.equal(calls.length, 2);
});

test('waitSec clamps both bounds and wakes concurrent status calls at completion', async (t) => {
  const { store, workers } = fixture(t);
  let finish;
  workers.codex = () => new Promise((resolve) => { finish = resolve; });
  const tasks = createTasks({ store, workers, account: 'default' });
  const { taskId } = tasks.submit(input);
  const delays = [];
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    delays.push(ms);
    return schedule(fn, ms, ...args);
  });
  const zero = await tasks.waitStatus('test', taskId, -5);
  assert.equal(zero.status, 'queued');
  const waits = [tasks.waitStatus('test', taskId), tasks.waitStatus('test', taskId, 999)];
  assert.deepEqual(delays, [15000, 25000]);
  await assert.rejects(tasks.waitStatus('other', taskId), /not found/i);
  assert.equal((await tasks.waitStatus('test', taskId, 0.01)).status, 'running');
  finish('done');
  assert.deepEqual((await Promise.all(waits)).map((task) => task.status), ['completed', 'completed']);
});

test('slow dispatch cancels by task ID and retains the snapshot until the worker actually stops', async (t) => {
  for (const confirmed of [true, false]) {
    let snapshot;
    let collects = 0;
    const controller = new AbortController();
    const codexCall = async (name, args, signal) => {
      if (name === 'codex_review') {
        snapshot = args.cwd;
        controller.abort();
        throw new Error('Dispatch timeout');
      }
      assert.equal(signal.aborted, false);
      assert.equal(fs.readFileSync(path.join(snapshot, 'sub/file'), 'utf8'), 'contents');
      if (name === 'codex_manage') {
        assert.deepEqual(args, { action: 'cancel', conversationId: 'T-test' });
        if (!confirmed) throw new Error('Bridge disconnected');
        return { ok: true, terminated: false, jobId: 'job-1' };
      }
      assert.equal(name, 'codex_collect');
      assert.equal(args.jobId, 'job-1');
      return { status: ++collects === 1 ? 'running' : 'canceled' };
    };
    await assert.rejects(runCodexReview({ id: 'T-test', objective: 'review' }, [{ name: 'sub/file', text: 'contents' }],
      { signal: controller.signal, codexCall }), /Dispatch timeout/);
    assert.equal(fs.existsSync(snapshot), !confirmed);
    if (confirmed) assert.equal(collects, 2);
    else t.after(() => fs.rmSync(snapshot, { recursive: true, force: true }));
  }
});

test('recovers crashed JSON and legacy PID locks and rejects a live owner', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-lock-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const file = path.join(dataDir, 'gateway.pid');
  const deadPid = Number(execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }));
  for (const old of [deadPid, { pid: deadPid, startedAt: new Date(0).toISOString() }]) {
    fs.writeFileSync(file, JSON.stringify(old));
    const owner = acquireLock(dataDir);
    const metadata = JSON.parse(fs.readFileSync(file));
    assert.equal(metadata.pid, process.pid);
    assert.ok(Date.parse(metadata.startedAt) > 0);
    assert.throws(() => acquireLock(dataDir), /already running/);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), metadata);
    owner.release();
    assert.deepEqual(fs.readdirSync(dataDir), []);
  }
});

test('a local pair command rotates the active window and invalidates prior consent requests', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-pair-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const lock = acquireLock(dataDir);
  try {
    const readUpdate = () => {
      const file = path.join(dataDir, 'pair-' + lock.runId + '.json');
      return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : null;
    };
    const auth = createOAuth({ dataDir, resource: new URL('https://example.test/mcp'),
      pairingCode: 'original', pairingUpdate: readUpdate });
    const client = { client_id: 'client', redirect_uris: ['https://oauth-redirect.googleusercontent.com/r/id'] };
    auth.provider.clientsStore.registerClient(client);
    const consent = async () => {
      let html;
      await auth.provider.authorize(client, { redirectUri: client.redirect_uris[0] },
        { set() {}, type() { return this; }, send(text) { html = text; } });
      return html.match(/name="request" value="([^"]+)"/)[1];
    };
    const old = await consent();
    const code = cli(dataDir, 'pair').match(/: ([0-9a-f]{24})/)[1];
    assert.equal(auth.pair(old, 'original'), null);
    assert.equal(auth.pair(old, code), null);
    const current = await consent();
    assert.ok(auth.pair(current, code));
    assert.equal(auth.pair(current, code), null);
    t.mock.method(Date, 'now', () => readUpdate().expiresAt + 1);
    await assert.rejects(consent(), /expired/);
  } finally { lock.release(); }
});

test('Quick Tunnel handles chunked output on either stream, missing executables, startup exit and timeout', async () => {
  for (const scenario of ['stdout', 'stderr', 'error', 'close', 'timeout', 'unregistered']) {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    let killed = false;
    child.kill = () => { killed = true; child.signalCode = 'SIGTERM'; child.emit('close', null); };
    const tunnel = startCloudflared(8910, { timeoutMs: 25, spawnChild(cmd, args, options) {
      assert.equal(cmd, 'cloudflared');
      assert.deepEqual(args, ['tunnel', '--protocol', 'http2', '--url', 'http://127.0.0.1:8910']);
      assert.equal(options.windowsHide, true);
      return child;
    } });
    if (scenario === 'error') {
      child.emit('error', Object.assign(new Error('missing'), { code: 'ENOENT' }));
      child.emit('close', -1);
      await assert.rejects(tunnel.url, /not found on PATH/);
    } else if (scenario === 'close') {
      child.exitCode = 1;
      child.emit('close', 1);
      await assert.rejects(tunnel.url, /exited/);
    } else if (scenario === 'timeout') {
      await assert.rejects(tunnel.url, /Timed out/);
    } else if (scenario === 'unregistered') {
      child.stderr.write('INF https://happy-day.trycloudflare.com |\nERR failed to dial to edge with quic\n');
      await assert.rejects(tunnel.url, /never registered an edge connection.*failed to dial/);
    } else {
      child[scenario].write('https://gateway.trycloudflare.com.evil.example\nINF https://happy-');
      child[scenario].write('day.trycloudflare.com |\nINF Registered tunnel connection connIndex=0 protocol=http2\n');
      assert.equal(await tunnel.url, 'https://happy-day.trycloudflare.com');
    }
    await tunnel.stop();
    if (child.exitCode == null) assert.ok(killed);
  }
});
