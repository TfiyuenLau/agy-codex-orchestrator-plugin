#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createStore, projectIdPattern, readJson, writeJson } from './store.mjs';

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

export function acquireLock(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = path.join(dataDir, 'gateway.pid');
  const owner = { pid: process.pid, startedAt: new Date().toISOString(), runId: randomUUID() };
  const candidate = path.join(dataDir, `.gateway-${owner.runId}.tmp`);
  const contents = JSON.stringify(owner);
  fs.writeFileSync(candidate, contents, { flag: 'wx', mode: 0o600 });

  function claim(target) {
    for (;;) {
      try { fs.linkSync(candidate, target); return; } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      let previous;
      try { previous = fs.readFileSync(target, 'utf8'); } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      let prior;
      try { prior = JSON.parse(previous); } catch { /* Interrupted legacy PID write. */ }
      if (alive(prior?.pid ?? prior)) throw new Error('A gateway is already running for this state directory.');
      // Serialize reclaimers of this exact generation. A crashed reclaimer can
      // itself be reclaimed using the same protocol. Never unlink a live successor.
      const generation = createHash('sha256').update(path.basename(target)).update(previous).digest('hex');
      const guard = path.join(dataDir, `.reclaim-${generation}`);
      claim(guard);
      try {
        let current;
        try { current = fs.readFileSync(target, 'utf8'); } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        if (current !== previous) continue;
        writeJson(target, owner);
        return;
      } finally {
        fs.unlinkSync(guard);
      }
    }
  }
  try { claim(file); } finally { fs.rmSync(candidate, { force: true }); }
  return { ...owner, release() {
    if (readJson(file)?.runId === owner.runId) fs.unlinkSync(file);
  } };
}

export function startCloudflared(port, { spawnChild = spawn, timeoutMs = 30_000, protocol = 'http2' } = {}) {
  const args = ['tunnel'];
  if (protocol && protocol !== 'auto') args.push('--protocol', protocol);
  args.push('--url', `http://127.0.0.1:${port}`);
  const child = spawnChild('cloudflared', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = new Promise((resolve) => child.once('close', resolve));
  const url = new Promise((resolve, reject) => {
    let assignedUrl = null;
    let registered = false;
    let lastError = '';
    const detail = () => (lastError ? ` (${lastError})` : '');
    const timer = setTimeout(() => {
      const reason = assignedUrl && !registered
        ? `cloudflared assigned ${assignedUrl} but never registered an edge connection${detail()}.`
        : `Timed out waiting for the cloudflared Quick Tunnel URL${detail()}.`;
      reject(new Error(reason));
    }, timeoutMs);
    const fail = (message) => { clearTimeout(timer); reject(new Error(message)); };
    const maybeReady = () => {
      if (assignedUrl && registered) { clearTimeout(timer); resolve(assignedUrl); }
    };
    child.once('error', (err) => fail(err.code === 'ENOENT' ? 'cloudflared was not found on PATH.' : err.message));
    child.once('close', () => fail(`cloudflared exited before tunnel became ready${detail()}.`));
    for (const stream of [child.stdout, child.stderr]) {
      let tail = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        tail = (tail + chunk).slice(-16_384);
        if (!assignedUrl) {
          const match = tail.match(/https:\/\/[a-z0-9]+(?:-[a-z0-9]+)*\.trycloudflare\.com(?=[\s/|]|$)/i);
          if (match) assignedUrl = match[0];
        }
        if (!registered && /Registered tunnel connection/i.test(tail)) registered = true;
        const errMatch = tail.match(/(?:^|\n)[^\n]*(?:\bERR\b|failed to dial[^\n]*)[^\n]*/gi);
        if (errMatch?.length) lastError = errMatch[errMatch.length - 1].trim().slice(0, 180);
        maybeReady();
      });
    }
  });
  return { url, closed, async stop() {
    if (child.exitCode == null && child.signalCode == null) child.kill();
    const timer = setTimeout(() => child.kill('SIGKILL'), 3_000);
    try { await closed; } finally { clearTimeout(timer); }
  } };
}

function approvalPreview(task) {
  return { taskId: task.id, projectId: task.projectId, objective: task.objective, files: task.targetFiles,
    agyAccount: task.account, approvalReason: task.approvalReason ?? 'Local approval requested by a previous gateway version.' };
}

async function reviewWorktree(command, id, dataDir, store) {
  const { createGatewayWorktrees, withWorktreeLock } = await import('./workers.mjs');
  const pending = () => store.listPendingWorktrees().find((task) => task.id === id);
  const initial = pending();
  if (!initial?.worktreeId) throw new Error('No pending-review worktree for this task.');
  return withWorktreeLock(dataDir, initial.worktreeId, async () => {
    const task = pending();
    if (!task) throw new Error('No pending-review worktree for this task.');
    const project = store.getProject(task.projectId);
    const worktrees = createGatewayWorktrees(dataDir);
    if (command === 'diff') {
      const { diffStat, fullDiff } = await worktrees.diffWorktree(project, task);
      const status = task.verifyPassed === undefined ? 'not run' : task.verifyPassed ? 'passed' : 'failed';
      const label = task.verifyCommand ? ` (${task.verifyCommand})` : '';
      const notes = [task.verifyOutputSummary, task.worktreeBlocked ? 'This worktree is blocked from merge.' : null];
      process.stdout.write([`Verification: ${status}${label}`, ...notes, diffStat, fullDiff].filter(Boolean).join('\n') + '\n');
      return;
    }
    if (command === 'merge') {
      if (task.worktreeBlocked) throw new Error('This worktree is blocked from merge. Inspect it locally or discard it.');
      const result = await worktrees.mergeWorktree(project, task);
      if (!result.merged) throw new Error(`Merge failed. The worktree was preserved. ${result.error ?? ''}`.trim());
      task.worktreeStatus = 'merged';
    } else {
      const result = await worktrees.discardWorktree(project, task);
      if (!result.discarded) throw new Error('The worktree could not be discarded.');
      task.worktreeStatus = 'discarded';
    }
    store.putTask(task);
    return { taskId: id, worktreeStatus: task.worktreeStatus };
  });
}

async function serve({ values, dataDir, account, store }) {
  const port = Number(values.port ?? '8789');
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('Invalid port.');
  if (values.tunnel && (values.tunnel !== 'cloudflared' || values['public-url'])) {
    throw new Error('Use --tunnel cloudflared or --public-url <origin>.');
  }
  let publicUrl = values['public-url'] ?? `http://127.0.0.1:${port}`;
  if (!values.tunnel && !values['probe-only'] && !values['public-url']) {
    // The same listener is usable with an MCP client on this machine.
    process.stderr.write('Serving on loopback. Set --public-url to the HTTPS origin advertised to Gemini.\n');
  }
  const model = values['agy-model'] ?? 'gemini-4-hydrogen-medium';
  if (!/^gemini-[a-z0-9.-]+$/.test(model)) throw new Error('Select an AGY Gemini model slug.');
  const lock = acquireLock(dataDir);
  const pairFile = path.join(dataDir, `pair-${lock.runId}.json`);
  const controller = new AbortController();
  const stopping = new Promise((resolve) => controller.signal.addEventListener('abort', resolve, { once: true }));
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  let tunnel;
  let server;
  let timer;
  let workers;
  let tasks;
  try {
    if (values.tunnel) {
      const protocol = values['tunnel-protocol'] ?? 'http2';
      if (!['http2', 'quic', 'auto'].includes(protocol)) throw new Error('Use --tunnel-protocol http2, quic, or auto.');
      tunnel = startCloudflared(port, { protocol });
      publicUrl = await Promise.race([tunnel.url, stopping]);
      if (controller.signal.aborted) return;
    }
    const { createApp } = await import('./server.mjs');
    if (!values['probe-only']) {
      const { createWorkers } = await import('./workers.mjs');
      const { createTasks } = await import('./tasks.mjs');
      workers = createWorkers({ dataDir, agyModel: model, signal: controller.signal });
      tasks = createTasks({ store, workers, account });
    }
    const code = randomBytes(12).toString('hex');
    const app = createApp({ publicUrl, dataDir, pairingCode: code, rePair: values['re-pair'],
      pairingUpdate: () => readJson(pairFile), tasks });
    server = await new Promise((resolve, reject) => {
      const listener = app.listen(port, '127.0.0.1', () => resolve(listener));
      listener.once('error', reject);
    });
    if (tasks) timer = setInterval(() => {
      try { tasks.processApprovals(); } catch { process.stderr.write('Unable to process local approvals.\n'); }
    }, 1000);
    process.stdout.write(`MCP URL: ${new URL('/mcp', publicUrl).href}\n`);
    if (app.locals.pairingOpen()) process.stdout.write(`One-time pairing code (10 minutes): ${code}\n`);
    else process.stdout.write('Existing pairing restored.\n');
    if (tunnel) {
      await Promise.race([stopping, tunnel.closed]);
      if (!controller.signal.aborted) throw new Error('cloudflared exited. Gateway stopped.');
    } else await stopping;
  } finally {
    clearInterval(timer);
    controller.abort();
    await tunnel?.stop();
    server?.closeAllConnections();
    if (server) await new Promise((resolve) => server.close(resolve));
    await tasks?.drained();
    await workers?.close();
    fs.rmSync(pairFile, { force: true });
    lock.release();
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}

async function main() {
  const { values, positionals: [command, ...args] } = parseArgs({
    allowPositionals: true,
    options: {
      'data-dir': { type: 'string' },
      'public-url': { type: 'string' },
      tunnel: { type: 'string' },
      'tunnel-protocol': { type: 'string' },
      're-pair': { type: 'boolean' },
      'agy-account': { type: 'string' },
      'agy-model': { type: 'string' },
      'probe-only': { type: 'boolean' },
      port: { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help || !command) {
    process.stdout.write(`Usage: gemini-gateway <command> [options]
  project <id> <git-root> [<pattern>...]  Register a repository or explicit tracked files
  project add|remove <id> <pattern>...    Update an explicit tracked file selection
  project allow-cmd <id> <prefix>...      Set allowed verification command prefixes
  project show <id>                     Show registration and verification settings
  projects                              List registered projects
  threshold [0-100]                   Read or set the AGY five-hour and weekly threshold
  approve <task-id>                   Approve a pending AGY task on this computer
  pending                             List tasks awaiting local approval
  worktrees                           List worktrees pending review
  diff <task-id>                      Show verification status and the local patch
  merge <task-id>                     Apply the reviewed patch to the repository
  discard <task-id>                   Remove the worktree and its changes
  pair                                Rotate the running gateway's pairing code
  serve [--tunnel cloudflared | --public-url <origin>] [--re-pair]

Options: --data-dir <path>, --agy-account <name>, --agy-model <slug>,
         --port <number>, --probe-only
`);
    return;
  }
  const dataDir = path.resolve(values['data-dir'] ?? path.join(os.homedir(), '.gemini-codex-gateway'));
  const account = values['agy-account'] ?? 'default';
  if (!projectIdPattern.test(account)) throw new Error('Invalid AGY account label.');
  const store = createStore(dataDir);
  if (command === 'serve' && !args.length) return serve({ values, dataDir, account, store });
  let result;
  if (command === 'pair' && !args.length) {
    const lock = readJson(path.join(dataDir, 'gateway.pid'));
    if (!lock?.runId || !alive(lock.pid)) throw new Error('Start the gateway before running pair.');
    const { pairingLifetime, secretHash } = await import('./oauth.mjs');
    const code = randomBytes(12).toString('hex');
    writeJson(path.join(dataDir, `pair-${lock.runId}.json`), { digest: secretHash(code), expiresAt: Date.now() + pairingLifetime });
    process.stdout.write(`One-time pairing code (10 minutes): ${code}\n`);
    return;
  } else if (command === 'project' && args[0] === 'show' && args.length === 2) {
    result = store.previewProject(store.getProject(args[1]));
  } else if (command === 'project' && args[0] === 'allow-cmd' && args.length >= 3) {
    result = { projectId: args[1], allowedVerifyCommands: store.setAllowedVerifyCommands(args[1], args.slice(2)) };
  } else if (command === 'project' && ['add', 'remove'].includes(args[0]) && args.length >= 3 && projectIdPattern.test(args[1])) {
    const project = store.getProject(args[1]);
    if (!project) throw new Error('Unknown project.');
    result = store.registerProject(project.id, project.root, args.slice(2), args[0]);
  } else if (command === 'project' && args.length >= 2 && !['show', 'allow-cmd', 'add', 'remove'].includes(args[0])) {
    result = store.registerProject(args[0], args[1], args.slice(2));
  } else if (command === 'projects' && !args.length) {
    result = store.listProjects();
  } else if (command === 'threshold' && args.length <= 1) {
    if (args.length) store.setThreshold(account, /^\d{1,3}$/.test(args[0]) ? Number(args[0]) : NaN);
    result = { account, weeklyApprovalThreshold: store.getThreshold(account) };
  } else if (command === 'pending' && !args.length) {
    result = store.listAwaitingApprovals().filter((task) => task.account === account).map(approvalPreview);
  } else if (command === 'worktrees' && !args.length) {
    result = store.listPendingWorktrees().map(({ id, projectId, filesChanged, insertions, deletions, verifyPassed }) => ({
      taskId: id, projectId, filesChanged: filesChanged ?? [], insertions: insertions ?? 0,
      deletions: deletions ?? 0, verifyPassed: verifyPassed ?? null,
    }));
  } else if (['diff', 'merge', 'discard'].includes(command) && args.length === 1) {
    result = await reviewWorktree(command, args[0], dataDir, store);
    if (result === undefined) return;
  } else if (command === 'approve' && args.length === 1) {
    const task = store.getTask(args[0]);
    if (task?.status !== 'awaiting_approval' || task.account !== account) throw new Error('No pending approval for this AGY account.');
    process.stdout.write(`${JSON.stringify(approvalPreview(task), null, 2)}\n`);
    store.approve(args[0], account);
    result = { taskId: args[0], approved: true };
  } else {
    throw new Error('Unknown command or invalid arguments. Run with --help.');
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
