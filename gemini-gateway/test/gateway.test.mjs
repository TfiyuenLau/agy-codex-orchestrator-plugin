import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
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
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createStateStore } from '../../packages/core/state-store.mjs';
import { buildCodexCatalogSummary } from '../../packages/core/model-routing.mjs';
import { createApp, makeMcpServer } from '../server.mjs';
import { createStore, readProjectFiles, sanitizeGatewayText, validateVerifyCommand } from '../store.mjs';
import { createTasks, selectAutoWorker } from '../tasks.mjs';
import { createWorkers, runAllowedVerifyCommand, runCodexReview, WorkerError } from '../workers.mjs';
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
      calls.push([task.selectedWorker, files.map(({ name }) => name)]);
      if (task.objective === 'limit') throw new WorkerError('rate_limited', '2027-01-01T00:00:00.000Z');
      return `Review complete.\n${files[0].text}\nfile:///a/private/path`;
    },
    async agy(task, files) {
      calls.push([task.selectedWorker, files.map(({ name }) => name)]);
      return 'AGY review complete.';
    },
    async agyQuota() { return { weeklyRemainingPct: 21, fiveHourRemainingPct: 60 }; },
    async codexQuota() { return { quota: { weeklyRemainingPct: 72 } }; },
  };
  return { folder, repo, dataDir, store, workers, calls };
}

const input = { projectId: 'test', requestId: 'request-1', targetFiles: ['source.txt'], objective: 'Review the registered file' };

const models = buildCodexCatalogSummary([
  { id: 'gpt-6.9-sol', supportedEfforts: [{ id: 'medium' }] },
  { id: 'gpt-6.10-sol', supportedEfforts: [{ id: 'medium' }, { id: 'high' }] },
  { id: 'gpt-6.11-astra', supportedEfforts: [{ id: 'medium' }, { id: 'high' }, { id: 'xhigh' }] },
], 'gpt-6.11-astra');

test('exposes routing and validates task routing fields through offline MCP', async (t) => {
  const { folder, store, workers } = fixture(t);
  const routingStore = createStateStore(path.join(folder, 'plugin'));
  routingStore.updateConfig({ routingProfile: 'quality' });
  const circuit = { status: 'cooldown', cooldownUntil: Date.now() + 600_000 };
  workers.codexQuota = async () => ({ quota: { fiveHourRemainingPct: 36, weeklyRemainingPct: 72 }, circuit, models });
  let routed;
  workers.codex = async ({ model, effort, routingReason }) => {
    routed = { model, effort, routingReason };
    return 'Review complete.';
  };
  const tasks = createTasks({ store, workers, account: 'default', routingStore });
  const mcp = makeMcpServer(tasks);
  const client = new Client({ name: 'routing-test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await mcp.close(); });
  await mcp.connect(serverTransport);
  await client.connect(clientTransport);
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  const quotaSpy = t.mock.method(workers, 'codexQuota');
  const agySpy = t.mock.method(workers, 'agyQuota');
  for (const name of ['project_search', 'project_tasks', 'project_git_status']) {
    assert.equal((await client.listTools()).tools.find((tool) => tool.name === name).annotations.readOnlyHint, true);
  }
  assert.equal((await call('project_search', { projectId: 'test', query: 'PRIVATE' })).structuredContent.totalMatches, 1);
  assert.equal((await call('project_tasks')).structuredContent.total, 0);
  assert.deepEqual((await call('project_git_status', { projectId: 'test' })).structuredContent.changedPaths, ['source.txt']);
  assert.equal((await call('project_tasks', { limit: 101 })).isError, true);
  assert.equal((await call('project_git_status', { projectId: 'test', commitLimit: 0 })).isError, true);
  assert.equal(quotaSpy.mock.callCount() + agySpy.mock.callCount(), 0);
  const quota = (await call('quota_status')).structuredContent;
  assert.equal(quota.routingProfile, 'quality');
  assert.deepEqual(quota.agy.recommendedModels, ['gemini-4-hydrogen-high', 'gemini-4-neon-high']);
  assert.deepEqual(quota.agy.avoidedFamilies, ['carbon']);
  assert.deepEqual(quota.codex, {
    fiveHourRemainingPct: 36, weeklyRemainingPct: 72, cooldownUntil: circuit.cooldownUntil,
    models: { latestSol: models.latestSol, latestAstra: models.latestAstra, defaultModel: models.latestAstra, available: models.available },
  });
  routingStore.updateConfig({ routingProfile: 'saver' });
  assert.equal((await call('quota_status')).structuredContent.routingProfile, 'saver');

  const fallback = { latestSol: null, latestAstra: null, defaultModel: null, available: [] };
  workers.codexQuota = async () => null;
  assert.deepEqual((await call('quota_status')).structuredContent.codex.models, fallback);

  const args = { ...input, worker: 'codex', model: '  gpt-6.11-astra ', effort: 'xhigh', routingReason: ' Iterative investigation ' };
  for (const patch of [{ model: 'x'.repeat(81) }, { effort: 'low' }, { routingReason: 'x'.repeat(121) }]) {
    assert.equal((await call('submit_task', { ...args, ...patch })).isError, true);
  }
  const queued = (await call('submit_task', args)).structuredContent;
  await tasks.drained();
  const settled = (await call('gateway_task_status', { projectId: input.projectId, taskId: queued.taskId })).structuredContent;
  const routing = { model: 'gpt-6.11-astra', effort: 'xhigh', routingReason: 'Iterative investigation' };
  assert.deepEqual(routed, routing);
  for (const [key, value] of Object.entries(routing)) {
    assert.equal(queued[key], value);
    assert.equal(settled[key], value);
  }
  assert.equal((await call('submit_task', args)).structuredContent.taskId, queued.taskId);
  for (const patch of [{ model: models.latestSol }, { effort: 'high' }, { routingReason: 'Different reason' }]) {
    assert.equal((await call('submit_task', { ...args, ...patch })).isError, true);
  }
});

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
    'gateway_ping', 'gateway_task_status', 'project_context', 'project_git_status', 'project_search', 'project_tasks',
    'project_tree', 'quota_status', 'submit_task', 'task_status',
  ]);
  assert.equal((await client.callTool({ name: 'gateway_ping' })).structuredContent.message, 'Gemini Gateway is connected.');
  const context = await client.callTool({ name: 'project_context', arguments: { projectId: 'test' } });
  const [registered] = context.structuredContent.projects;
  assert.deepEqual(registered, { projectId: 'test', scopeMode: 'files', targetFiles: ['source.txt'],
    allowedVerifyCommands: store.getProject('test').allowedVerifyCommands,
    git: { branch: registered.git.branch, headShort: '', clean: false }, pendingWorktrees: [], awaitingApprovals: [] });
  assert.ok(registered.git.branch);
  const tree = await client.callTool({ name: 'project_tree', arguments: { projectId: 'test', prefix: 'source', limit: 1 } });
  assert.deepEqual(tree.structuredContent.files.map(({ path: name }) => name), ['source.txt']);
  assert.equal(tools.find(({ name }) => name === 'project_tree').annotations.readOnlyHint, true);
  const rejectedWrite = await client.callTool({ name: 'submit_task', arguments: {
    ...input, mode: 'write', targetFiles: ['new.txt'], verifyCommand: 'node --test; npm test',
  } });
  assert.equal(rejectedWrite.isError, true);
  const queued = await client.callTool({ name: 'submit_task', arguments: input });
  await tasks.drained();
  const status = await client.callTool({
    name: 'gateway_task_status', arguments: { projectId: 'test', taskId: queued.structuredContent.taskId },
  });
  assert.equal(status.structuredContent.status, 'completed');
  assert.equal(status.structuredContent.mode, 'read');
  assert.equal(status.structuredContent.selectedWorker, 'codex');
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

test('repo-wide project trees are dynamic, filter secrets, and stat files without reading contents', (t) => {
  const { repo, dataDir, store } = fixture(t);
  const registration = JSON.parse(cli(dataDir, 'project', 'repo', repo));
  assert.equal(registration.mode, 'repo');
  assert.deepEqual(registration.files, []);
  fs.mkdirSync(path.join(repo, 'src'));
  const tracked = ['src/a.mjs', 'src/b.mjs', 'src/client.pem', 'src/private.KEY', 'backup.p12', 'site.pfx',
    'id_rsa.pub', 'id_ed25519-work', '.npmrc', 'src/credentials.json', 'src/secrets-local.txt'];
  for (const name of [...tracked, 'src/untracked.mjs']) fs.writeFileSync(path.join(repo, name), 'private data');
  const git = (...args) => execFileSync('git', args, { cwd: repo });
  git('add', '--', ...tracked);
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    assert.ok(!String(file).startsWith(repo), 'project_tree must not open a source file');
    return open(file, ...args);
  });
  assert.deepEqual(store.getProjectTree('repo', { prefix: 'src\\', limit: 1 }), {
    projectId: 'repo', scopeMode: 'repo', files: [{ path: 'src/a.mjs', bytes: 12 }], truncated: true,
  });
  assert.deepEqual(store.getProjectTree('repo').files.map(({ path: name }) => name), ['source.txt', 'src/a.mjs', 'src/b.mjs']);
  assert.deepEqual(store.getProjectTree('test').files.map(({ path: name }) => name), ['source.txt']);
  assert.throws(() => store.getProjectTree('repo', { prefix: '../outside' }), /project-relative/);
  t.mock.restoreAll();
  assert.equal(readProjectFiles(store.getProject('repo'), ['src/a.mjs'])[0].text, 'private data');
  assert.throws(() => readProjectFiles(store.getProject('repo'), ['src/untracked.mjs']), /registered scope/);
  assert.throws(() => readProjectFiles(store.getProject('repo'), ['src/client.pem']), /project-relative/);
});

test('auto routing compares the weaker window of each pool and falls back to Codex on ties or unknowns', () => {
  const quota = (fiveHourRemainingPct, weeklyRemainingPct) => ({ fiveHourRemainingPct, weeklyRemainingPct });
  const choose = (agyQuota, codexQuota, status = 'closed') => selectAutoWorker({
    agyQuota, codexQuota, codexCircuit: { status }, threshold: 25,
  });
  assert.equal(choose(quota(80, 65), quota(90, 40)), 'agy');
  assert.equal(choose(quota(80, 35), quota(90, 40)), 'codex');
  assert.equal(choose(quota(80, 40), quota(40, 90)), 'codex');
  assert.equal(choose(quota(80, 90), quota(50)), 'codex');
  assert.equal(choose(quota(80, 90), quota(50), 'cooldown'), 'agy');
  assert.equal(choose(quota(80, 25), quota(20, 10), 'cooldown'), 'codex');
  assert.equal(choose(quota(80, NaN), quota(20, 10), 'cooldown'), 'codex');
  assert.equal(choose(quota(Infinity, 80), quota(20, 10)), 'codex');
});

test('an auto-selected AGY worker still requires approval if quota falls before dispatch', async (t) => {
  const { store, workers, calls } = fixture(t);
  let probes = 0;
  workers.agyQuota = async () => ({ fiveHourRemainingPct: ++probes === 1 ? 85 : 24, weeklyRemainingPct: 80 });
  workers.codexQuota = async () => ({ quota: { fiveHourRemainingPct: 45, weeklyRemainingPct: 50 } });
  const tasks = createTasks({ store, workers, account: 'default' });
  const { taskId } = tasks.submit(input);
  await tasks.drained();
  assert.equal(tasks.status('test', taskId).selectedWorker, 'agy');
  assert.equal(tasks.status('test', taskId).status, 'awaiting_approval');
  assert.deepEqual(calls, []);
  store.approve(taskId, 'default');
  tasks.processApprovals();
  await tasks.drained();
  assert.equal(tasks.status('test', taskId).status, 'completed');
  assert.deepEqual(calls, [['agy', ['source.txt']]]);
});

test('write tasks verify offline, resume across workers, and support local review, merge, conflicts and discard', async (t) => {
  const { repo, dataDir, store } = fixture(t);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('config', '--local', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(repo, 'large.txt'), 'x'.repeat(70_000) + '\n');
  fs.writeFileSync(path.join(repo, 'conflict.txt'), 'original\n');
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'node --test verify.test.mjs' } }));
  fs.writeFileSync(path.join(repo, 'verify.test.mjs'), `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import test from 'node:test';
    test('offline worktree', () => {
      assert.equal(process.env.GATEWAY_VERIFY_SECRET, undefined);
      assert.equal(process.env.HTTPS_PROXY, undefined);
      assert.equal(process.env.npm_config_offline, 'true');
      assert.ok(fs.existsSync('.git'));
      assert.ok(fs.lstatSync('node_modules').isSymbolicLink());
      assert.notEqual(fs.readFileSync('conflict.txt', 'utf8').trim(), 'worker conflict');
    });
  `);
  git('add', '--', 'large.txt', 'conflict.txt', 'package.json', 'verify.test.mjs');
  const baseline = git('-c', 'user.name=Gateway Test', '-c', 'user.email=test@local',
    'commit-tree', git('write-tree'), '-m', 'Test baseline');
  git('update-ref', 'HEAD', baseline);
  store.registerProject('test', repo, []);
  fs.mkdirSync(path.join(repo, 'node_modules'));
  const initialSecret = process.env.GATEWAY_VERIFY_SECRET;
  process.env.GATEWAY_VERIFY_SECRET = 'local credential';
  t.after(() => {
    if (initialSecret === undefined) delete process.env.GATEWAY_VERIFY_SECRET;
    else process.env.GATEWAY_VERIFY_SECRET = initialSecret;
  });

  let codexPath;
  let calls = 0;
  const agyPaths = [];
  const workers = createWorkers({
    dataDir,
    async codexWriteCall(tool, args) {
      calls += 1;
      if (tool === 'codex_collect') {
        assert.equal(args.jobId, 'job-write');
        return { status: 'succeeded', summary: `Edited ${codexPath} and /opt/private/fixture.` };
      }
      assert.equal(tool, 'codex_dispatch');
      assert.equal(args.isolated, false);
      assert.equal(args.sandbox, 'workspace-write');
      assert.equal(args.verifyCommand, undefined);
      assert.equal(args.model, models.latestAstra);
      assert.equal(args.effort, 'high');
      assert.equal(args.routingReason, 'Scoped worktree edit');
      assert.deepEqual(args.targetFiles, ['large.txt', 'new file.txt']);
      codexPath = args.cwd;
      assert.equal(fs.existsSync(path.join(codexPath, 'node_modules')), false);
      assert.notEqual(codexPath, repo);
      fs.appendFileSync(path.join(codexPath, 'large.txt'), 'codex\n');
      fs.writeFileSync(path.join(codexPath, 'new file.txt'), 'created\n');
      return { status: 'running', jobId: 'job-write' };
    },
    agyWorker: {
      async readQuota() { return { gemini: { fiveHourRemainingPct: 80, weeklyRemainingPct: 78 } }; },
      async write({ objective, cwd, targetFiles, model }) {
        agyPaths.push(cwd);
        assert.equal(fs.existsSync(path.join(cwd, 'node_modules')), false);
        if (objective === 'Resume edits') {
          assert.equal(model, 'gemini-4-neon-high');
          assert.equal(cwd, codexPath);
          const pending = JSON.parse(cli(dataDir, 'worktrees'));
          assert.equal(pending.length, 0, 'an active continuation must hold the worktree out of local review');
          assert.deepEqual(targetFiles, ['new file.txt']);
          const file = path.join(cwd, targetFiles[0]);
          assert.equal(fs.readFileSync(file, 'utf8'), 'created\n');
          fs.appendFileSync(file, 'agy\n');
        } else if (objective === 'Out of scope') {
          fs.writeFileSync(path.join(cwd, 'unexpected.txt'), 'outside target list\n');
        } else {
          fs.writeFileSync(path.join(cwd, 'conflict.txt'), 'worker conflict\n');
        }
        return `Edited in ${cwd}.`;
      },
    },
  });
  t.after(() => workers.close());
  workers.codexQuota = async () => ({ quota: { fiveHourRemainingPct: 93, weeklyRemainingPct: 92 }, models });
  const tasks = createTasks({ store, workers, account: 'default' });
  const write = { ...input, mode: 'write', targetFiles: ['large.txt', 'new file.txt'],
    verifyCommand: 'node --test verify.test.mjs', effort: 'high', routingReason: 'Scoped worktree edit' };
  for (const verifyCommand of ['', 'node --testing', 'node --test verify.test.mjs && npm test', 'node --test\n',
    'node --test --import=data:code', 'node --test ../outside.mjs', 'npm run test-malicious']) {
    assert.throws(() => tasks.submit({ ...write, verifyCommand }), /verification|allowlist/i);
  }
  assert.throws(() => tasks.submit({ ...write, targetFiles: ['new.key'] }), /registered scope/);
  assert.throws(() => tasks.submit({ ...input, verifyCommand: 'npm test' }), /write mode/);
  assert.equal(calls, 0);
  assert.equal(store.listPendingWorktrees().length, 0);
  const first = tasks.submit(write);
  await tasks.drained();
  const firstStatus = tasks.status('test', first.taskId);
  assert.equal(firstStatus.status, 'completed', JSON.stringify(firstStatus));
  assert.equal(firstStatus.selectedWorker, 'codex');
  assert.deepEqual(firstStatus.filesChanged, ['large.txt', 'new file.txt']);
  assert.equal(firstStatus.insertions, 2);
  assert.equal(firstStatus.deletions, 0);
  assert.equal(firstStatus.verifyPassed, true);
  assert.match(firstStatus.diffStat, /large.txt/);
  assert.equal(firstStatus.worktreeStatus, 'pending_review');
  assert.equal(store.getTask(first.taskId).workerJobId, 'job-write');
  assert.equal(calls, 2);
  assert.ok(!JSON.stringify(firstStatus).includes('worktreePath'));
  assert.ok(!JSON.stringify(firstStatus).includes('/opt/private'));
  assert.ok(!JSON.stringify(firstStatus).includes(JSON.stringify(codexPath).slice(1, -1)));
  assert.equal(fs.existsSync(path.join(repo, 'new file.txt')), false);
  assert.ok(!fs.readFileSync(path.join(repo, 'large.txt'), 'utf8').includes('codex'));
  assert.throws(() => tasks.submit({ ...write, mode: 'read' }), /different task/);

  const configured = JSON.parse(cli(dataDir, 'project', 'allow-cmd', 'test', 'npm test', 'node --test verify.test.mjs'));
  assert.deepEqual(configured.allowedVerifyCommands, ['npm test', 'node --test verify.test.mjs']);
  assert.throws(() => validateVerifyCommand(store.getProject('test'), 'node --test another.mjs'), /allowlist/);
  assert.throws(() => tasks.submit({ ...write, resumeTaskId: first.taskId, projectId: 'other' }), /Unknown project/);
  assert.throws(() => tasks.submit({ ...write, resumeTaskId: 'T-0000000000000000', requestId: 'unknown-parent' }), /pending-review/);
  const resumed = tasks.submit({ ...write, requestId: 'resume', objective: 'Resume edits', worker: 'agy',
    resumeTaskId: first.taskId, targetFiles: ['new file.txt'], verifyCommand: 'npm test', model: 'gemini-4-neon-high' });
  await tasks.drained();
  const resumedStatus = tasks.status('test', resumed.taskId);
  assert.equal(resumedStatus.status, 'completed', JSON.stringify(resumedStatus));
  assert.equal(resumedStatus.verifyPassed, true, JSON.stringify(resumedStatus));
  assert.equal(resumedStatus.selectedWorker, 'agy');
  assert.equal(resumedStatus.resumedFromTaskId, first.taskId);
  assert.equal(resumedStatus.insertions, 3);
  assert.deepEqual(store.getTask(resumed.taskId).history.map(({ worker }) => worker), ['codex', 'agy']);
  assert.deepEqual(store.listPendingWorktrees().map(({ id }) => id), [resumed.taskId]);
  assert.deepEqual(agyPaths, [codexPath]);
  assert.throws(() => tasks.submit({ ...write, requestId: 'stale', resumeTaskId: first.taskId }), /pending-review/);

  const conflict = tasks.submit({ ...write, requestId: 'conflict', worker: 'agy', objective: 'Change conflict',
    targetFiles: ['conflict.txt'] });
  const rejected = tasks.submit({ ...write, requestId: 'unexpected', worker: 'agy', objective: 'Out of scope',
    targetFiles: ['conflict.txt'] });
  await tasks.drained();
  const failure = tasks.status('test', conflict.taskId);
  assert.equal(failure.status, 'completed');
  assert.equal(failure.verifyPassed, false);
  assert.match(failure.verifyOutputSummary, /exit code/);
  assert.equal(tasks.status('test', rejected.taskId).errorCode, 'out_of_scope_changes');
  const blockedMerge = spawnSync(process.execPath, [cliPath, '--data-dir', dataDir, 'merge', rejected.taskId], { encoding: 'utf8' });
  assert.equal(blockedMerge.status, 1);
  assert.match(blockedMerge.stderr, /blocked from merge/);
  assert.equal(JSON.parse(cli(dataDir, 'discard', rejected.taskId)).worktreeStatus, 'discarded');

  const listed = JSON.parse(cli(dataDir, 'worktrees'));
  assert.equal(listed.length, 2);
  assert.deepEqual(listed.find(({ taskId }) => taskId === resumed.taskId), {
    taskId: resumed.taskId, projectId: 'test', filesChanged: ['large.txt', 'new file.txt'],
    insertions: 3, deletions: 0, verifyPassed: true,
  });
  const diff = cli(dataDir, 'diff', resumed.taskId);
  assert.match(diff, /Verification: passed/);
  assert.match(diff, /^\+agy$/m);
  assert.match(diff, /^\+codex$/m);
  assert.equal(JSON.parse(cli(dataDir, 'merge', resumed.taskId)).worktreeStatus, 'merged');
  assert.equal(fs.readFileSync(path.join(repo, 'new file.txt'), 'utf8'), 'created\nagy\n');
  assert.equal(fs.existsSync(codexPath), false);
  assert.equal(tasks.status('test', resumed.taskId).worktreeStatus, 'merged');

  fs.writeFileSync(path.join(repo, 'conflict.txt'), 'local conflict\n');
  const merge = spawnSync(process.execPath, [cliPath, '--data-dir', dataDir, 'merge', conflict.taskId], { encoding: 'utf8' });
  assert.equal(merge.status, 1);
  assert.match(merge.stderr, /worktree was preserved/i);
  assert.equal(fs.readFileSync(path.join(repo, 'conflict.txt'), 'utf8'), 'local conflict\n');
  const conflictPath = store.getTask(conflict.taskId).worktreePath;
  assert.equal(fs.existsSync(conflictPath), true);
  assert.equal(JSON.parse(cli(dataDir, 'discard', conflict.taskId)).worktreeStatus, 'discarded');
  assert.equal(fs.existsSync(conflictPath), false);
  assert.equal(tasks.status('test', conflict.taskId).worktreeStatus, 'discarded');
  assert.deepEqual(JSON.parse(cli(dataDir, 'worktrees')), []);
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

test('forwards selected models to Codex snapshots and AGY reviews', async (t) => {
  const { dataDir } = fixture(t);
  const files = [{ name: 'source.txt', text: 'Known fixture' }];
  const signal = new AbortController().signal;
  const calls = [];
  const hooks = {
    signal, setWorkerJobId() {}, async codexQuota() { return { models }; },
    async codexCall(name, args) {
      assert.equal(name, 'codex_review');
      assert.equal(fs.readFileSync(path.join(args.cwd, 'source.txt'), 'utf8'), files[0].text);
      calls.push(args);
      return { status: 'succeeded', summary: 'Reviewed.' };
    },
  };
  const task = { id: 'T-review', objective: 'Review' };
  await runCodexReview(task, files, hooks);
  assert.equal(calls[0].model, models.latestAstra);
  assert.equal(calls[0].effort, 'medium');
  const routing = { model: models.latestAstra, effort: 'xhigh', routingReason: 'Stubborn cross-module bug' };
  await runCodexReview({ ...task, ...routing }, files, hooks);
  for (const [key, value] of Object.entries(routing)) assert.equal(calls[1][key], value);
  assert.equal(fs.existsSync(calls[0].cwd), false);

  const agyWorker = {
    async review({ model, files: snapshot }) {
      assert.equal(model, 'gemini-4-neon-high');
      assert.deepEqual(snapshot, files);
      return 'Reviewed.';
    },
  };
  const workers = createWorkers({ dataDir, agyWorker });
  t.after(() => workers.close());
  assert.equal(await workers.agy({ ...task, model: 'gemini-4-neon-high' }, files), 'Reviewed.');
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

test('resumed writes serialize by worktree and inherited files under a custom concurrency limit', async (t) => {
  const { store, workers } = fixture(t);
  const id = 'T-0000000000000001';
  store.putTask({ id, projectId: 'test', status: 'completed', worktreeId: id, worktreePath: 'isolated',
    worktreeStatus: 'pending_review', targetFiles: ['old.txt'], worktreeTargetFiles: ['old.txt', 'shared.txt'] });
  const started = [];
  const finish = {};
  workers.write = ({ task, setWorktree }) => new Promise((resolve) => {
    if (task.worktreePath) setWorktree({ worktreePath: task.worktreePath });
    started.push(task.objective);
    finish[task.objective] = () => resolve({ summary: 'done' });
  });
  const tasks = createTasks({ store, workers, account: 'default', maxConcurrency: 2 });
  const submit = (name, resumeTaskId) => tasks.submit({ ...input, worker: 'codex', mode: 'write',
    requestId: name, objective: name, targetFiles: [name + '.txt'], resumeTaskId });
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  submit('first', id);
  await tick();
  const second = submit('second', id);
  submit('shared');
  submit('other');
  submit('last');
  await tick();
  assert.deepEqual(started, ['first', 'other']);
  finish.first();
  await tick();
  assert.equal(started.at(-1), 'second');
  finish.other();
  await tick();
  assert.equal(started.at(-1), 'last');
  finish.last();
  finish.second();
  await tick();
  assert.equal(started.at(-1), 'shared');
  finish.shared();
  await tasks.drained();
  assert.equal(tasks.status('test', second.taskId).status, 'completed');
  assert.equal(submit('second', id).taskId, second.taskId);
  assert.deepEqual(store.listPendingWorktrees().map((task) => task.id), [second.taskId]);
});


test('verification mounts only missing dependencies and cleans up on success, failure and abort', async (t) => {
  const { repo, folder } = fixture(t);
  const cwd = path.join(folder, 'isolated');
  for (const sub of ['', 'pkg', 'existing']) {
    fs.mkdirSync(path.join(repo, sub, 'node_modules', '.bin'), { recursive: true });
    fs.mkdirSync(path.join(cwd, sub), { recursive: true });
  }
  fs.mkdirSync(path.join(cwd, 'existing/node_modules'));
  const project = { allowedVerifyCommands: ['node check.cjs'] };
  const run = (signal) => runAllowedVerifyCommand(project, 'node check.cjs', cwd, signal, { projectRoot: repo });
  const check = () => {
    for (const sub of ['', 'pkg']) assert.equal(fs.lstatSync(path.join(cwd, sub, 'node_modules'), { throwIfNoEntry: false }), undefined);
    assert.ok(fs.lstatSync(path.join(cwd, 'existing/node_modules')).isDirectory());
  };
  const script = path.join(cwd, 'check.cjs');
  fs.writeFileSync(script, [
    "const fs = require('fs'), path = require('path'), assert = require('assert');",
    "for (const sub of ['', 'pkg']) {",
    "  assert(fs.lstatSync(path.join(sub, 'node_modules')).isSymbolicLink());",
    "  assert(process.env.PATH.split(path.delimiter).includes(path.resolve(sub, 'node_modules/.bin')));",
    "}",
    "assert.equal(process.env.NODE_PATH, path.resolve('node_modules'));",
  ].join('\n'));
  const success = await run();
  assert.ok(success.verifyPassed, success.verifyOutputSummary);
  check();
  fs.appendFileSync(script, [
    "console.log('Assertion failed: expected 42', process.cwd(), process.env.TEMP);",
    "console.log('noise\\n'.repeat(800));",
    "console.error('Error: missing module TOKEN=hidden https://private.example', require('fs').realpathSync('node_modules'));",
    "process.exitCode = 2;",
  ].join('\n'));
  const { verifyOutputSummary: summary } = await run();
  assert.match(summary, /^Verification failed \(exit code 2\)\./);
  assert.match(summary, /expected 42/);
  assert.match(summary, /missing module/);
  assert.doesNotMatch(summary, /hidden|private|gateway-verify-|gemini-gateway-test-/);
  assert.ok(summary.length <= 1200);
  check();
  assert.equal((await run(AbortSignal.abort())).verifyPassed, false);
  check();
});


test('gateway sanitization removes credentials, links, PEM and local paths', () => {
  const safe = sanitizeGatewayText([
    'Bearer hidden sk-hidden ghp_hidden AIzahidden https://hidden.example /home/hidden C:\\hidden\\path',
    'API_KEY=hidden MY_TOKEN: hidden DB_SECRET="hidden text" PASSWORD=hidden',
    '-----BEGIN PRIVATE KEY-----\nhidden\n-----END PRIVATE KEY-----',
    'local hidden folder',
  ].join('\n'), ['local hidden folder']);
  assert.doesNotMatch(safe, /hidden/);
  assert.match(safe, /\[redacted\]/);
});

test('search counts scoped literal and regex hits, skips unsafe and non-text files and limits previews', (t) => {
  const { store, repo } = fixture(t);
  const write = (name, data) => fs.writeFileSync(path.join(repo, name), data);
  write('source.txt', 'TOKEN=private Foo. foo.\nxx Foo. ' + 'x'.repeat(40000));
  write('.env', 'Foo.');
  write('untracked', 'Foo.');
  write('binary', 'Foo.\0');
  write('invalid', Buffer.from([70, 111, 111, 46, 255]));
  write('oversized', 'Foo.' + 'a'.repeat(256 * 1024));
  write('other', 'Foo.');
  execFileSync('git', ['-C', repo, 'add', '--', 'binary', 'invalid', 'oversized', 'other']);
  const result = store.searchProject('test', { query: 'foo.', limit: 1 });
  assert.equal(result.totalMatches, 3);
  assert.equal(result.filesMatched, 1);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.matches, [{ path: 'source.txt', line: 1, column: 15, preview: 'TOKEN=[redacted] Foo. foo.' }]);
  store.registerProject('test', repo);
  const all = store.searchProject('test', { query: 'F.o\\.', regex: true, caseSensitive: true });
  assert.equal(all.filesMatched, 2);
  assert.equal(all.totalMatches, 3);
  assert.equal(all.matches.at(-1).preview.length, 120);
  assert.equal(store.searchProject('test', { query: 'foo.', prefix: 'other' }).totalMatches, 1);
  assert.throws(() => store.searchProject('test', { query: '[', regex: true }), /regular expression/);
  assert.throws(() => store.searchProject('test', { query: 'x', prefix: '../' }), /prefix/);
});

test('Git status counts checkout changes but restricts paths and sanitizes history', (t) => {
  const { store, repo } = fixture(t);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const baseline = git('-c', 'user.name=Gateway Test', '-c', 'user.email=test@local',
    'commit-tree', git('write-tree'), '-m', 'TOKEN=hidden https://private.example ' + 'x'.repeat(180));
  git('update-ref', 'HEAD', baseline);
  const clean = store.getProjectGitStatus('test');
  assert.equal(clean.clean, true);
  assert.equal(clean.headShort, baseline.slice(0, 7));
  assert.equal(clean.recentCommits[0].subject.length, 120);
  assert.doesNotMatch(clean.recentCommits[0].subject, /private|hidden/);
  fs.appendFileSync(path.join(repo, 'source.txt'), 'modified');
  fs.appendFileSync(path.join(repo, '.env'), 'staged');
  git('add', '--', '.env');
  fs.writeFileSync(path.join(repo, 'other file'), 'new');
  const status = store.getProjectGitStatus('test', { commitLimit: 1 });
  assert.deepEqual([status.clean, status.stagedCount, status.modifiedCount, status.untrackedCount], [false, 1, 1, 1]);
  assert.deepEqual(status.changedPaths, ['source.txt']);
  store.registerProject('test', repo);
  assert.deepEqual(store.getProjectGitStatus('test').changedPaths.sort(), ['other file', 'source.txt']);
});

test('concurrency defaults to three, bypasses conflicting writes and drains through the last queued job', async (t) => {
  const { workers, store } = fixture(t);
  const started = [];
  const finish = {};
  const hold = (task) => new Promise((resolve) => {
    started.push(task.objective);
    finish[task.objective] = () => resolve(task.mode === 'write' ? { summary: 'ok' } : 'ok');
  });
  workers.write = ({ task }) => hold(task);
  workers.codex = hold;
  const tasks = createTasks({ store, workers, account: 'default' });
  const submit = (id, file, mode = 'write') => tasks.submit({ ...input, worker: 'codex', requestId: id,
    objective: id, targetFiles: [file], mode });
  submit('a', 'source.txt');
  const conflict = submit('b', 'source.txt');
  submit('c', 'c.txt');
  submit('read', 'source.txt', 'read');
  submit('read2', 'source.txt', 'read');
  let drained = false;
  const done = tasks.drained().then(() => { drained = true; });
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  await tick();
  assert.deepEqual(started, ['a', 'c', 'read']);
  finish.c();
  await tick();
  assert.equal(started.at(-1), 'read2');
  assert.equal(tasks.status('test', conflict.taskId).status, 'queued');
  finish.a();
  finish.read();
  finish.read2();
  await tick();
  assert.equal(started.at(-1), 'b');
  assert.equal(drained, false);
  finish.b();
  await done;
  const result = tasks.status('test', conflict.taskId);
  assert.equal(result.status, 'completed');
  assert.ok(Date.parse(result.updatedAt) >= Date.parse(result.createdAt));
});

test('task history and project context omit private fields and honor pending ownership', (t) => {
  const { store, workers } = fixture(t);
  const tasks = createTasks({ store, workers, account: 'default' });
  const row = { projectId: 'test', objective: 'hidden', status: 'completed', worktreePath: 'hidden',
    worktreeStatus: 'pending_review', targetFiles: ['source.txt'], createdAt: '2025-01-01T00:00:00Z' };
  const id = 'T-0000000000000001';
  const next = 'T-0000000000000002';
  store.putTask({ ...row, id });
  store.putTask({ ...row, id: next, resumedFromTaskId: id, updatedAt: '2026-02-01T00:00:00Z' });
  store.putTask({ id: 'T-0000000000000003', projectId: 'test', status: 'awaiting_approval', createdAt: '2025-02-01T00:00:00Z' });
  const recent = tasks.listTasks({ projectId: 'test', limit: 1 });
  assert.equal(recent.total, 3);
  assert.equal(recent.truncated, true);
  assert.equal(recent.tasks[0].taskId, next);
  assert.doesNotMatch(JSON.stringify(recent), /hidden/);
  assert.equal(tasks.listTasks({ status: 'pending_review' }).total, 1);
  assert.equal(tasks.listTasks({ status: 'completed' }).total, 2);
  assert.equal(tasks.listTasks({ projectId: 'other' }).total, 0);
  const [context] = tasks.projects('test');
  assert.deepEqual(context.pendingWorktrees.map((task) => task.taskId), [next]);
  assert.equal(context.awaitingApprovals.length, 1);
  assert.doesNotMatch(JSON.stringify(context), /hidden/);
});
