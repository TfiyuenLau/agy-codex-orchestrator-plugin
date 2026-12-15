#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, stripVTControlCharacters } from 'node:util';
import { applyConfigFlags, main as bridgeMain, resolveCliDataDir } from '../../bridge/cli.mjs';
import { createStateStore } from '../core/state-store.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const isWindows = process.platform === 'win32';
const dot = ' \u00b7 ';
const configOptions = {
  get: { type: 'boolean' },
  profile: { type: 'string' },
};

const help = `Usage: agy-orch <command> [options]

  config   View or edit Codex and AGY settings
  watch    Monitor IDE jobs
  wait     Wait for a job to finish (see wait --help)
  web      Run Gemini Web worker commands (see web --help)
  plugin   Manage the plugin (install, update, uninstall, status, doctor)
  agy-mcp  Start the AGY worker MCP server over Stdio

codex-orch is an alias for agy-orch.
`;
const configHelp = `Usage: agy-orch config [options]

  --get [--json]                   Show the saved settings
  --data-dir <path>                Override the shared plugin data directory
  --profile <balanced|quality|saver>  Set the Superagent routing profile
`;
const watchHelp = `Usage: agy-orch watch [--once] [--json] [--interval <ms>] [--no-quota]
                     [--data-dir <path>]
`;

const waitHelp = `Usage: agy-orch wait <jobId> [--timeout <sec>] [--interval <ms>] [--data-dir <path>] [--json]
Wait up to 180 seconds by default, polling every 500 ms as a fallback.
Exit 0 on any terminal status or 124 with current progress on timeout.
`;
const terminalStatuses = new Set([
  'succeeded', 'failed', 'rate_limited', 'blocked', 'canceled', 'login_required', 'captcha_required',
]);

function oneLine(value) {
  return stripVTControlCharacters(String(value ?? '')).replace(/[\p{Cc}\s]+/gu, ' ').trim();
}

function installSourceDir() {
  try {
    const { sourceDir } = JSON.parse(fs.readFileSync(path.join(root, '.install-meta.json'), 'utf8'));
    return typeof sourceDir === 'string' && path.isAbsolute(sourceDir) ? sourceDir : null;
  } catch {
    return null;
  }
}

function isFile(file) {
  return fs.statSync(file, { throwIfNoEntry: false })?.isFile();
}

function config(flags, io) {
  const { get, json, 'data-dir': dataDir, profile } = flags;
  if (io.stdin.isTTY && io.stdout.isTTY && !get && !json && profile === undefined) {
    return bridgeMain(['config', ...(dataDir === undefined ? [] : [`--data-dir=${dataDir}`])], io);
  }

  const pluginStore = createStateStore(resolveCliDataDir(dataDir, io.env));
  const { config: plugin } = applyConfigFlags(pluginStore, { profile });
  io.stdout.write(json ? `${JSON.stringify({ plugin }, null, 2)}\n` : `Routing: ${oneLine(plugin.routingProfile)}\n`);
  return 0;
}

async function waitForJob(args, { env, stdout }) {
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
    timeout: { type: 'string', default: '180' },
    interval: { type: 'string', default: '500' },
    'data-dir': { type: 'string' },
    json: { type: 'boolean' },
  } });
  const [jobId] = positionals;
  if (positionals.length !== 1 || !jobId.trim()) throw new Error(waitHelp);
  const timeout = Number(values.timeout) * 1000;
  const interval = Number(values.interval);
  if (!values.timeout.trim() || !Number.isFinite(timeout) || timeout < 0 || timeout > 2147483647) {
    throw new Error('--timeout expects a nonnegative duration in seconds up to 2147483.');
  }
  if (!Number.isInteger(interval) || interval < 1 || interval > 2147483647) {
    throw new Error('--interval expects 1 to 2147483647 milliseconds.');
  }

  const store = createStateStore(resolveCliDataDir(values['data-dir'], env));
  const filename = path.basename(store.getJobStatePath(jobId));
  const started = Date.now();
  let state;
  await new Promise((resolve) => {
    let watcher;
    function check(expired = false) {
      state = store.readJobState(jobId) ?? state;
      if (!expired && !terminalStatuses.has(state?.status)) return;
      watcher?.close();
      clearInterval(poll);
      clearTimeout(deadline);
      resolve();
    }
    const poll = setInterval(check, interval);
    const deadline = setTimeout(() => check(true), timeout);
    // Watch the directory before reading so atomic replacements cannot race setup.
    try {
      watcher = fs.watch(store.getJobsDir(), (_, name) => {
        if (!name || name === filename) check();
      });
      watcher.on('error', () => watcher.close());
    } catch {
      // Polling remains available on filesystems without watch support.
    }
    check(timeout === 0);
  });

  const status = state?.status ?? 'unknown';
  const done = terminalStatuses.has(status);
  const elapsedSec = Math.max(0, Math.floor((Date.now() - (state?.startedAtMs ?? started)) / 1000));
  const result = done
    ? { jobId, status, receipt: state.receipt ?? null }
    : { jobId, status, phase: state?.phase ?? null, liveActivity: state?.liveActivity ?? null, elapsedSec };
  const detail = done
    ? state.receipt?.summary ?? state.summary ?? (typeof state.receipt === 'string' ? state.receipt : '')
    : [result.phase, result.liveActivity, `${elapsedSec}s elapsed`].filter(Boolean).join(dot);
  stdout.write(values.json ? JSON.stringify(result) + '\n' : [jobId, status, detail].map(oneLine).filter(Boolean).join(dot) + '\n');
  return done ? 0 : 124;
}

function runEntry(entry, args, { env, stdin, stdout, stderr }) {
  const stdio = [
    stdin === process.stdin ? 'inherit' : 'pipe',
    stdout === process.stdout ? 'inherit' : 'pipe',
    stderr === process.stderr ? 'inherit' : 'pipe',
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args], { stdio, env });
    child.stdout?.on('data', (chunk) => stdout.write(chunk));
    child.stderr?.on('data', (chunk) => stderr.write(chunk));
    if (child.stdin) {
      child.stdin.on('error', (error) => {
        if (error.code !== 'EPIPE') reject(error);
      });
      if (stdin.pipe) stdin.pipe(child.stdin);
      else child.stdin.end();
    }
    const forwardSignal = (signal) => child.kill(signal);
    if (!isWindows) process.on('SIGINT', forwardSignal);
    process.on('SIGTERM', forwardSignal);
    child.once('error', reject);
    child.once('close', (code, signal) => {
      process.off('SIGINT', forwardSignal);
      process.off('SIGTERM', forwardSignal);
      if (child.stdin) stdin.unpipe?.(child.stdin);
      resolve(code ?? 128 + os.constants.signals[signal]);
    });
  });
}

export async function main(argv = process.argv.slice(2), io = {}) {
  const { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, env = process.env } = io;
  const streams = { ...io, stdin, stdout, stderr, env };
  const [command = 'help', ...args] = argv;
  const wantsHelp = args.includes('--help') || args.includes('-h');
  try {
    if (['help', '--help', '-h'].includes(command)) {
      stdout.write(help);
      return 0;
    }
    if (command === 'config' || command === 'watch') {
      if (wantsHelp) {
        stdout.write(command === 'config' ? configHelp : watchHelp);
        return 0;
      }
      if (command === 'watch') return await bridgeMain(argv, streams);
      const { values: flags } = parseArgs({ args, options: {
        'data-dir': { type: 'string' },
        json: { type: 'boolean' },
        ...configOptions,
      } });
      return await config(flags, streams);
    }
    if (command === 'wait') {
      if (wantsHelp) {
        stdout.write(waitHelp);
        return 0;
      }
      return await waitForJob(args, streams);
    }
    if (command === 'web') {
      const entry = path.join(root, 'packages', 'gemini-web-worker', 'cli.mjs');
      if (!isFile(entry)) throw new Error('Gemini Web worker CLI is unavailable here. Expected packages/gemini-web-worker/cli.mjs.');
      return await runEntry(entry, args, streams);
    }
    if (command === 'plugin') {
      let entry = path.join(root, 'scripts', 'manage.mjs');
      if (!isFile(entry)) {
        const sourceDir = installSourceDir();
        if (sourceDir) entry = path.join(sourceDir, 'scripts', 'manage.mjs');
        if (!sourceDir || !isFile(entry)) {
          const source = sourceDir ? `the source checkout at ${sourceDir}` : 'a source checkout';
          throw new Error(`Plugin manager is unavailable here. Run "node scripts/manage.mjs" from ${source}.`);
        }
      }
      return await runEntry(entry, args, streams);
    }
    if (command === 'agy-mcp') {
      if (wantsHelp) {
        stdout.write('Usage: agy-orch agy-mcp\nStarts the AGY worker MCP server over Stdio.\n');
        return 0;
      }
      if (args.length) throw new Error('agy-mcp does not accept arguments. See agy-orch agy-mcp --help.');
      return await runEntry(path.join(root, 'packages', 'agy-worker', 'mcp-server.mjs'), [], streams);
    }
    throw new Error(`Unknown command: ${command}. See agy-orch --help.`);
  } catch (error) {
    stderr.write(`agy-orch: ${oneLine(error.message)}\n`);
    return 1;
  }
}

const entry = process.argv[1];
if (entry && isFile(entry) && pathToFileURL(fs.realpathSync(entry)).href === import.meta.url) {
  process.exitCode = await main();
}
