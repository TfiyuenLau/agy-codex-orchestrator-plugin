import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import * as core from '../../packages/core/index.mjs';
import * as routing from '../../packages/core/model-routing.mjs';
import * as platform from '../platform.mjs';
import * as usage from '../agy-usage.mjs';
import * as state from '../state-store.mjs';
import * as subagents from '../agy-subagents.mjs';
import { createAgyWorker, WorkerError } from '../../packages/agy-worker/driver.mjs';
import { createAgyMcpServer } from '../../packages/agy-worker/mcp-server.mjs';

const quota = {
  source: 'agy-cli',
  gemini: { fiveHourRemainingPct: 70, fiveHourResetsInSec: null, weeklyRemainingPct: 34, weeklyResetsInSec: null },
  claudeGpt: { fiveHourRemainingPct: 51, fiveHourResetsInSec: null, weeklyRemainingPct: 20, weeklyResetsInSec: null },
};

test('shared core exports all bridge APIs through the original shims', () => {
  assert.equal(core.isWindows, process.platform === 'win32');
  assert.equal(typeof core.parseAgyUsageWindows, 'function');
  assert.equal(typeof core.createStateStore, 'function');
  assert.equal(typeof core.syncAgySubagentsState, 'function');
  assert.equal(typeof core.resolveDefaultCodexModel, 'function');
  assert.deepEqual({ ...core }, { ...platform, ...usage, ...routing, ...state, ...subagents });
});

test('AGY worker reads both quota groups and runs a sandboxed stream-json review', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-worker-test-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const mockCli = path.join(dataDir, 'mock-agy.mjs');
  await fs.writeFile(mockCli, String.raw`
    import fs from 'node:fs';
    const args = process.argv.slice(2);
    if (args[0] === 'usage') {
      process.stdout.write('Gemini\t5h\t70%\nGemini\tweekly\t34%\nClaude/GPT\t5h\t51%\nClaude/GPT\tweekly\t20%\n');
    } else {
      const model = args[args.indexOf('--model') + 1];
      const send = (event) => process.stdout.write(JSON.stringify(event) + '\r\n');
      if (model === 'limited') {
        process.stderr.write('HTTP 429: resource exhausted');
        process.exitCode = 1;
      } else if (model === 'logged-out') {
        send({ event: 'result', result: { status: 'ERROR', error: 'Authentication required' } });
      } else if (model === 'invalid-output') {
        process.stdout.write('malformed output');
      } else {
        const message = JSON.parse(fs.readFileSync(0, 'utf8'));
        send({ event: 'result', result: { status: 'SUCCESS', response: 'Earlier result' } });
        send({ event: 'progress' });
        send({ event: 'result', result: { status: 'SUCCESS', response: JSON.stringify({
          args, message, cwd: process.cwd(), inherited: process.env.AGY_WORKER_TEST_MARKER,
        }) } });
      }
    }
  `);

  const worker = createAgyWorker({
    agyCommand: { command: process.execPath, baseArgs: [mockCli] },
    agyModel: 'default-model',
    dataDir,
    environment: { ...process.env, AGY_WORKER_TEST_MARKER: 'present' },
  });
  assert.deepEqual(await worker.readQuota(), quota);

  const input = { objective: 'Check the sample', files: [{ name: 'sample.txt', text: 'Sample contents' }] };
  const { args, message, cwd, inherited } = JSON.parse(await worker.review(input));
  assert.equal(cwd, await fs.realpath(dataDir));
  assert.equal(inherited, 'present');
  assert.deepEqual(args.slice(0, 8), [
    '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--disable-slash-commands', '--mode', 'plan', '--sandbox',
  ]);
  assert.equal(args[8], '--settings');
  assert.deepEqual(JSON.parse(args[9]), {
    toolPermission: 'strict',
    allowNonWorkspaceAccess: false,
    useG1Credits: false,
    permissions: { deny: ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)', 'mcp(*)'] },
  });
  assert.deepEqual(args.slice(10), ['--model', 'default-model', '--print-timeout', '4m']);
  assert.equal(message.event, 'user');
  assert.ok(message.message.content.includes(input.objective));
  assert.ok(message.message.content.endsWith(JSON.stringify(input.files)));

  const writeDir = path.join(dataDir, 'isolated');
  await fs.mkdir(writeDir);
  const writeInput = { objective: 'Update the sample', cwd: writeDir, targetFiles: ['sample.txt'] };
  const write = JSON.parse(await worker.write(writeInput));
  assert.equal(write.cwd, await fs.realpath(writeDir));
  assert.equal(write.args[write.args.indexOf('--mode') + 1], 'accept-edits');
  assert.ok(write.args.includes('--sandbox'));
  assert.ok(write.args.includes('--disable-slash-commands'));
  assert.deepEqual(JSON.parse(write.args[write.args.indexOf('--settings') + 1]), {
    toolPermission: 'strict',
    allowNonWorkspaceAccess: false,
    useG1Credits: false,
    permissions: { deny: ['command(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)', 'mcp(*)'] },
  });
  assert.ok(write.message.message.content.includes(writeInput.objective));
  assert.ok(write.message.message.content.endsWith(JSON.stringify(writeInput.targetFiles)));
  for (const cwd of ['relative', mockCli, path.join(dataDir, 'missing')]) {
    await assert.rejects(worker.write({ ...writeInput, cwd }), /existing absolute workspace directory/);
  }

  for (const [model, code] of [
    ['limited', 'rate_limited'],
    ['logged-out', 'login_required'],
    ['invalid-output', 'agy_failed'],
    ['--no-sandbox', 'agy_failed'],
  ]) {
    await assert.rejects(worker.review({ ...input, model }), (error) => {
      assert.ok(error instanceof WorkerError);
      assert.equal(error.code, code);
      return true;
    });
  }
});

test('AGY MCP returns quota and review results and caps aggregate UTF-8 file text', async (t) => {
  const reviews = [];
  const worker = {
    async readQuota() { return quota; },
    async review(args) {
      reviews.push(args);
      return 'Review complete.';
    },
  };
  const server = createAgyMcpServer({ worker });
  const client = new Client({ name: 'agy-worker-test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(() => Promise.all([client.close(), server.close()]));
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  assert.deepEqual(client.getServerVersion(), { name: 'agy-worker', version: '1.4.0' });
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(), ['agy_quota', 'agy_review']);
  assert.ok(tools.every(({ annotations }) => annotations.readOnlyHint));
  assert.deepEqual((await client.callTool({ name: 'agy_quota' })).structuredContent, quota);

  const input = {
    objective: 'Check both files',
    files: [{ name: 'a.txt', text: 'é'.repeat(16_000) }, { name: 'b.txt', text: 'x'.repeat(32_000) }],
    model: 'review-model',
  };
  const review = (args) => client.callTool({ name: 'agy_review', arguments: args });
  assert.deepEqual((await review(input)).structuredContent, { status: 'succeeded', summary: 'Review complete.' });
  const oversized = { ...input, files: [...input.files, { name: 'c.txt', text: 'x' }] };
  const rejection = await review(oversized);
  assert.equal(rejection.isError, true);
  assert.match(rejection.content[0].text, /64,000-byte limit/);
  assert.deepEqual(reviews, [input]);
});

test('the optional AGY server launches and speaks MCP over stdio', async (t) => {
  const entry = fileURLToPath(new URL('../../packages/agy-worker/mcp-server.mjs', import.meta.url));
  const client = new Client({ name: 'agy-worker-stdio-test', version: '1' });
  const errors = [];
  client.onerror = (error) => errors.push(error);
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry] }));
  const { tools } = await client.listTools();
  assert.equal(tools.length, 2);
  assert.deepEqual(errors, []);
});
