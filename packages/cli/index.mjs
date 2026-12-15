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
const watchHeading = `codex-orchestrator${dot}CLI Monitor\n`;
const configOptions = {
  get: { type: 'boolean' },
  profile: { type: 'string' },
  'agy-account': { type: 'string' },
  'gateway-threshold': { type: 'string' },
};
const watchOptions = {
  once: { type: 'boolean' },
  interval: { type: 'string' },
  'no-quota': { type: 'boolean' },
};

const help = `Usage: agy-orch <command> [options]

  config   View or edit Codex, AGY, and Gateway settings
  watch    Monitor IDE jobs and Gemini Gateway approvals
  wait     Wait for a job to finish (see wait --help)
  web      Run Gemini Web worker commands (see web --help)
  gateway  Run Gemini Gateway commands (see gateway --help)
  plugin   Manage the plugin (install, update, uninstall, status, doctor)
  agy-mcp  Start the AGY worker MCP server over Stdio

codex-orch is an alias for agy-orch.
`;
const configHelp = `Usage: agy-orch config [options]

  --get [--json]                   Show the saved settings
  --data-dir <path>                Override the shared plugin data directory
  --profile <balanced|quality|saver>  Set the Superagent routing profile
  --gateway-data-dir <path>        Default: ~/.gemini-codex-gateway
  --agy-account <name>             Default: default
  --gateway-threshold <0-100>      Set the account's AGY approval threshold
`;
const watchHelp = `Usage: agy-orch watch [--once] [--json] [--interval <ms>] [--no-quota]
                     [--data-dir <path>] [--gateway-data-dir <path>]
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

async function openGatewayStore(dir, env) {
  const home = (isWindows ? env.USERPROFILE || env.HOME : env.HOME || env.USERPROFILE) || os.homedir();
  const dataDir = path.resolve(dir ?? path.join(home, '.gemini-codex-gateway'));
  const { createStore, projectIdPattern, taskIdPattern } = await import('../../gemini-gateway/store.mjs');
  const store = createStore(dataDir);
  return {
    dataDir, store, projectIdPattern,
    readActivity() {
      const projectCount = store.listProjects().filter(Boolean).length;
      const pending = store.listAwaitingApprovals();
      const worktrees = store.listPendingWorktrees();
      return {
        projectCount,
        pendingApprovalCount: pending.length,
        pendingTaskIds: pending.map((task) => task.id).filter((id) => taskIdPattern.test(id)).sort(),
        pendingWorktreeCount: worktrees.length,
        pendingWorktreeTaskIds: worktrees.map((task) => task.id).sort(),
      };
    },
  };
}

function showConfig(plugin, gateway, stdout, json) {
  if (json) {
    stdout.write(`${JSON.stringify({ plugin, gateway }, null, 2)}\n`);
    return;
  }
  const gatewaySummary = [
    oneLine(gateway.dataDir),
    `AGY account: ${gateway.agyAccount}`,
    `Approval threshold: ${gateway.approvalThreshold}%`,
    `Projects: ${gateway.projectCount}`,
    `Pending AGY approvals: ${gateway.pendingApprovalCount}`,
  ].join(dot);
  stdout.write(`Routing: ${oneLine(plugin.routingProfile)}\nGateway: ${gatewaySummary}\n`);
}

function config(flags, gateway, io) {
  const { get, json, 'data-dir': dataDir, 'agy-account': agyAccount = 'default', 'gateway-threshold': threshold, ...pluginFlags } = flags;
  if (!gateway.projectIdPattern.test(agyAccount)) throw new Error('Invalid AGY account label.');
  if (threshold !== undefined && (!/^\d{1,3}$/.test(threshold) || Number(threshold) > 100)) {
    throw new Error('--gateway-threshold expects an integer from 0 to 100.');
  }
  if (io.stdin.isTTY && io.stdout.isTTY && !get && !json && threshold === undefined && !Object.keys(pluginFlags).length) {
    return bridgeMain(['config', ...(dataDir === undefined ? [] : [`--data-dir=${dataDir}`])], io);
  }

  const { projectCount, pendingApprovalCount } = gateway.readActivity();
  const approvalThreshold = threshold === undefined ? gateway.store.getThreshold(agyAccount) : Number(threshold);
  const pluginStore = createStateStore(resolveCliDataDir(dataDir, io.env));
  const { config: plugin } = applyConfigFlags(pluginStore, pluginFlags);
  if (threshold !== undefined) gateway.store.setThreshold(agyAccount, approvalThreshold);
  showConfig(plugin, { dataDir: gateway.dataDir, agyAccount, approvalThreshold, projectCount, pendingApprovalCount }, io.stdout, json);
  return 0;
}

function watch(flags, gateway, io) {
  const args = Object.entries(flags).map(([key, value]) => value === true ? `--${key}` : `--${key}=${value}`);
  const write = (chunk, ...options) => {
    // Bridge watch writes one complete snapshot at a time, separate from menu prompts.
    if (typeof chunk !== 'string' || (!flags.json && !stripVTControlCharacters(chunk).startsWith(watchHeading))) {
      return io.stdout.write(chunk, ...options);
    }
    const activity = gateway.readActivity();
    if (!activity.projectCount && !activity.pendingApprovalCount && !activity.pendingWorktreeCount) {
      return io.stdout.write(chunk, ...options);
    }
    if (flags.json) {
      const snapshot = JSON.parse(chunk);
      snapshot.gateway = { dataDir: gateway.dataDir, ...activity };
      return io.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`, ...options);
    }
    const ids = activity.pendingTaskIds.length ? `  Task IDs: ${activity.pendingTaskIds.join(', ')}\n` : '';
    const worktreeIds = activity.pendingWorktreeTaskIds.length
      ? `  Worktree task IDs: ${activity.pendingWorktreeTaskIds.join(', ')}\n` : '';
    return io.stdout.write(`${chunk}\nGATEWAY\n  Projects: ${activity.projectCount}${dot}Pending AGY approvals: ${activity.pendingApprovalCount}${dot}Pending worktrees: ${activity.pendingWorktreeCount}\n${ids}${worktreeIds}`, ...options);
  };
  const stdout = new Proxy(io.stdout, {
    get(target, key) {
      if (key === 'write') return write;
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return bridgeMain(['watch', ...args], { ...io, stdout });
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
      const { values: { 'gateway-data-dir': gatewayDir, ...flags } } = parseArgs({ args, options: {
        'data-dir': { type: 'string' },
        'gateway-data-dir': { type: 'string' },
        json: { type: 'boolean' },
        ...(command === 'config' ? configOptions : watchOptions),
      } });
      const gateway = await openGatewayStore(gatewayDir, env);
      return await (command === 'config' ? config(flags, gateway, streams) : watch(flags, gateway, streams));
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
    if (command === 'gateway') {
      const entry = path.join(root, 'gemini-gateway', 'cli.mjs');
      if (!isFile(entry)) {
        const sourceDir = installSourceDir();
        const source = sourceDir ? `the source checkout at ${sourceDir}` : 'a source checkout';
        throw new Error(`Gemini Gateway CLI is unavailable here. Run "node gemini-gateway/cli.mjs" from ${source}, or "node cli.mjs" from the standalone dist/gemini-gateway directory.`);
      }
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
