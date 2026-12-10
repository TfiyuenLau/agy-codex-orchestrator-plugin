import path from 'node:path';
import { snapshotDisabledFeatures } from './app-server-driver.mjs';
import { resolveCodexCommand, spawnSafe } from '../platform.mjs';
import {
  DriverUnavailableError,
  RateLimitError,
  buildEnvWithExtraPath,
  describeEfforts,
  isRateLimitSignal,
  normalizeRateLimits,
  normalizeUsage,
  readConfiguredDefaultModel,
  summarizeActivityFromItem,
} from './interface.mjs';

function extractTextFromAgentItem(item) {
  if (!item || typeof item !== 'object') return '';
  if (typeof item.text === 'string') return item.text;
  if (Array.isArray(item.content)) {
    return item.content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part.text === 'string') return part.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function parseVersionString(output) {
  if (typeof output !== 'string') return null;
  const match = /([0-9]+\.[0-9]+\.[0-9]+[^\s]*)/.exec(output);
  return match ? match[1] : null;
}

function parseAuthOutput(stdout, stderr) {
  const combined = `${stdout || ''}\n${stderr || ''}`.trim();
  if (!combined || /not logged in|unauthenticated|signed out/i.test(combined)) {
    return { signedIn: false, mode: null, accountEmail: null };
  }
  const emailMatch = /([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})/i.exec(combined);
  let mode = 'chatgpt';
  if (/api[\s_-]?key/i.test(combined)) {
    mode = 'apiKey';
  } else if (/chatgpt|oauth/i.test(combined)) {
    mode = 'chatgpt';
  }
  return {
    signedIn: true,
    mode,
    accountEmail: emailMatch ? emailMatch[1] : null,
  };
}

function terminateChild(child) {
  if (!child || child.killed) return;
  try {
    child.kill('SIGTERM');
  } catch {
    try {
      child.kill();
    } catch {
      // ignore
    }
    return;
  }
  const forceTimer = setTimeout(() => {
    try {
      if (!child.killed) {
        child.kill('SIGKILL');
      }
    } catch {
      // ignore
    }
  }, 1000);
  if (typeof forceTimer.unref === 'function') {
    forceTimer.unref();
  }
  child.once('exit', () => clearTimeout(forceTimer));
}

export class ExecJsonDriver {
  constructor({
    env = process.env,
    spawnFn = spawnSafe,
    resolveCommandFn = resolveCodexCommand,
    loginProbeTimeoutMs = 5000,
  } = {}) {
    this.name = 'exec-json';
    this.env = env;
    this.spawnFn = spawnFn;
    this.resolveCommandFn = resolveCommandFn;
    this.loginProbeTimeoutMs = loginProbeTimeoutMs;

    this.cachedVersion = null;
    this.cachedRateLimits = null;
    this.lastError = null;
    this.activeRuns = new Set();
    this.runsByThread = new Map(); // threadId -> runEntry
    this.loginChild = null;
  }

  _spawnCodex(subArgs, { cwd = undefined, env = this.env } = {}) {
    let resolved;
    try {
      resolved = this.resolveCommandFn(env);
    } catch (err) {
      throw new DriverUnavailableError(err?.message || 'Unable to resolve codex command.', {
        cause: err,
      });
    }
    if (resolved.useShell && (this.env.CODEX_GATEWAY_READ_ONLY === '1' || subArgs.includes('--strict-config'))) {
      throw new Error('Snapshot reviews require a directly executable Codex CLI.');
    }
    const fullArgs = [...(resolved.baseArgs || []), ...subArgs];
    const spawnOpts = {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    };
    if (resolved.useShell) {
      spawnOpts.shell = true;
    }
    try {
      return this.spawnFn(resolved.command, fullArgs, spawnOpts);
    } catch (err) {
      throw new DriverUnavailableError(err?.message || 'Failed to spawn codex CLI.', {
        cause: err,
      });
    }
  }

  _runShortCommand(subArgs, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = this._spawnCodex(subArgs);
      } catch (err) {
        reject(err);
        return;
      }

      let stdout = '';
      let stderr = '';
      let settled = false;

      const finish = (err, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(result);
      };

      const timer = setTimeout(() => {
        terminateChild(child);
        finish(new Error(`codex ${subArgs[0] || ''} timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }

      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.end();
      }
      if (child.stdout) {
        child.stdout.on('data', (d) => {
          stdout += d.toString('utf8');
        });
      }
      if (child.stderr) {
        child.stderr.on('data', (d) => {
          stderr += d.toString('utf8');
        });
      }
      child.on('error', (err) => {
        const wrapped =
          err?.code === 'ENOENT'
            ? new DriverUnavailableError(`Codex CLI binary not found: ${err.message}`, { cause: err })
            : err;
        finish(wrapped);
      });
      child.on('close', (code) => {
        finish(null, { code: code ?? 1, stdout, stderr });
      });
    });
  }

  async getStatus() {
    try {
      const { code, stdout, stderr } = await this._runShortCommand(['--version'], 8000);
      if (code === 0) {
        this.cachedVersion = parseVersionString(stdout || stderr) || this.cachedVersion;
        this.lastError = null;
        return {
          active: this.name,
          status: 'ready',
          version: this.cachedVersion,
          lastError: null,
        };
      }
      this.lastError = (stderr || stdout || `codex --version exited with code ${code}`).trim();
      return {
        active: 'unavailable',
        status: 'unavailable',
        version: null,
        lastError: this.lastError,
      };
    } catch (err) {
      this.lastError = err?.message || 'Codex CLI unavailable.';
      return {
        active: 'unavailable',
        status: 'unavailable',
        version: null,
        lastError: this.lastError,
      };
    }
  }

  async getAuthStatus() {
    try {
      const { code, stdout, stderr } = await this._runShortCommand(['login', 'status'], 8000);
      if (code !== 0) {
        return { signedIn: false, mode: null, accountEmail: null };
      }
      return parseAuthOutput(stdout, stderr);
    } catch {
      return { signedIn: false, mode: null, accountEmail: null };
    }
  }

  async startLogin({ deviceCode = false } = {}) {
    const auth = await this.getAuthStatus();
    if (auth.signedIn) {
      return {
        started: false,
        alreadySignedIn: true,
        authUrl: null,
        deviceCode: null,
        message: 'Codex CLI is already signed in.',
      };
    }

    if (this.loginChild && !this.loginChild.killed) {
      terminateChild(this.loginChild);
      this.loginChild = null;
    }

    const args = deviceCode ? ['login', '--device-auth'] : ['login'];
    const child = this._spawnCodex(args);
    this.loginChild = child;

    return await new Promise((resolve) => {
      let combined = '';
      let authUrl = null;
      let extractedCode = null;
      let settled = false;

      const done = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };

      const scan = (chunk) => {
        combined += chunk.toString('utf8');
        if (!authUrl) {
          const urlMatch = /(https?:\/\/[^\s"'<>]+)/i.exec(combined);
          if (urlMatch) authUrl = urlMatch[1];
        }
        if (!extractedCode) {
          const codeMatch = /\b([A-Z0-9]{4}-[A-Z0-9]{4,5})\b/.exec(combined);
          if (codeMatch) extractedCode = codeMatch[1];
        }
        if (authUrl && (!deviceCode || extractedCode)) {
          done({
            started: true,
            alreadySignedIn: false,
            authUrl,
            deviceCode: extractedCode,
            message: extractedCode
              ? 'Open the verification URL and enter the device code to sign in.'
              : 'Open the ChatGPT sign-in URL in your browser to complete authentication.',
          });
        }
      };

      if (child.stdout) child.stdout.on('data', scan);
      if (child.stderr) child.stderr.on('data', scan);

      child.on('error', (err) => {
        done({
          started: false,
          alreadySignedIn: false,
          authUrl: null,
          deviceCode: null,
          message: err?.message || 'Failed to launch codex login.',
        });
      });

      child.on('exit', (code) => {
        if (this.loginChild === child) {
          this.loginChild = null;
        }
        if (!settled) {
          done({
            started: code === 0,
            alreadySignedIn: false,
            authUrl,
            deviceCode: extractedCode,
            message:
              combined.trim().slice(0, 240) ||
              (code === 0 ? 'Login flow completed.' : `codex login exited with code ${code}.`),
          });
        }
      });

      const timer = setTimeout(() => {
        done({
          started: true,
          alreadySignedIn: false,
          authUrl,
          deviceCode: extractedCode,
          message: authUrl
            ? 'Open the ChatGPT sign-in URL in your browser to complete authentication.'
            : 'Codex login started. Complete sign-in in your browser or terminal.',
        });
      }, this.loginProbeTimeoutMs);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }
    });
  }

  async listModels() {
    const defaultModel = readConfiguredDefaultModel(this.env);
    return {
      available: defaultModel ? [{
        id: defaultModel, label: defaultModel, isDefault: true,
        defaultReasoningEffort: null, supportedEfforts: describeEfforts(),
      }] : [],
      defaultModel,
    };
  }

  async getRateLimits() {
    return this.cachedRateLimits;
  }

  _buildExecArgs({ cwd, threadId, model, effort, sandbox, restrictedReadOnly }) {
    const resolvedSandbox = sandbox === 'read-only' ? 'read-only' : 'workspace-write';
    const configArgs = [
      '-c',
      'approval_policy="never"',
      '-c',
      `sandbox_mode="${resolvedSandbox}"`,
      '-c',
      'sandbox_workspace_write.network_access=false',
      '-c',
      'web_search="disabled"',
    ];
    if (effort && effort !== 'auto') {
      configArgs.push('-c', `model_reasoning_effort="${effort}"`);
    }

    if (restrictedReadOnly || this.env.CODEX_GATEWAY_READ_ONLY === '1') {
      if (!cwd || !path.isAbsolute(cwd)) throw new Error('A snapshot directory is required.');
      // This CLI treats sandbox_mode and default_permissions as mutually exclusive.
      const args = ['exec', '--json', '--ephemeral', '--strict-config', '--ignore-user-config',
        '--ignore-rules', '--skip-git-repo-check', '-C', cwd,
        '-c', 'default_permissions="gateway-snapshot"',
        '-c', `permissions.gateway-snapshot={filesystem={${JSON.stringify(cwd)}="read"},network={enabled=false}}`,
        '-c', 'approval_policy="never"', '-c', 'web_search="disabled"',
        '-c', 'mcp_servers={}'];
      for (const feature of snapshotDisabledFeatures) args.push('--disable', feature);
      if (effort && effort !== 'auto') args.push('-c', `model_reasoning_effort="${effort}"`);
      if (model) args.push('-m', model);
      return [...args, '-'];
    }
    if (threadId) {
      // Note: `codex exec resume` (0.173.0) omits `-s`/`-C` flags; sandbox is enforced via `-c` and `cwd` via spawn.
      const args = ['exec', 'resume', '--json', '--skip-git-repo-check', ...configArgs];
      if (model) {
        args.push('-m', model);
      }
      args.push(threadId, '-');
      return args;
    }

    const args = ['exec', '--json', '--skip-git-repo-check', '-s', resolvedSandbox];
    if (cwd) {
      args.push('-C', cwd);
    }
    args.push(...configArgs);
    if (model) {
      args.push('-m', model);
    }
    args.push('-');
    return args;
  }

  async runTurn({
    cwd,
    prompt,
    threadId = null,
    model = null,
    effort = null,
    sandbox = 'workspace-write',
    restrictedReadOnly = false,
    extraPath = null,
    onEvent = null,
    onActivity = null,
    signal = null,
  }) {
    const args = this._buildExecArgs({ cwd, threadId, model, effort, sandbox, restrictedReadOnly });
    const spawnEnv = buildEnvWithExtraPath(this.env, extraPath);
    const child = this._spawnCodex(args, { cwd, env: spawnEnv });

    return await new Promise((resolve, reject) => {
      const entry = {
        child,
        threadId: threadId || null,
        interrupted: false,
      };
      this.activeRuns.add(entry);
      if (threadId) {
        this.runsByThread.set(threadId, entry);
      }

      let stdoutBuffer = '';
      let stderrText = '';
      let eventsCount = 0;
      let usage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
      let rateLimits = this.cachedRateLimits;
      let turnFailureMessage = null;
      let turnFailureInfo = null;
      const completedMessages = new Map();
      const deltaMessages = [];
      let settled = false;

      const emitActivity = (act) => {
        if (typeof onActivity === 'function' && act) {
          try {
            onActivity(act);
          } catch {
            // ignore
          }
        }
      };

      const cleanup = () => {
        this.activeRuns.delete(entry);
        if (entry.threadId && this.runsByThread.get(entry.threadId) === entry) {
          this.runsByThread.delete(entry.threadId);
        }
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const onAbort = () => {
        entry.interrupted = true;
        terminateChild(child);
      };

      if (signal) {
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      const handleEvent = (ev) => {
        if (!ev || typeof ev !== 'object') return;
        eventsCount += 1;

        if (typeof onEvent === 'function') {
          try {
            onEvent(ev);
          } catch {
            // ignore
          }
        }

        const type = ev.type || ev.method || '';

        const discoveredThreadId =
          ev.thread_id || ev.threadId || ev.session_id || ev.thread?.id || null;
        if (discoveredThreadId && !entry.threadId) {
          entry.threadId = discoveredThreadId;
          this.runsByThread.set(discoveredThreadId, entry);
        }

        if (type === 'thread.started' || type === 'turn.started') {
          emitActivity({ phase: 'starting', liveActivity: 'Starting Codex turn' });
          return;
        }

        if (type === 'item.started' || type === 'item.updated' || type === 'item.completed') {
          const item = ev.item;
          const act = summarizeActivityFromItem(item);
          if (act) emitActivity(act);

          if (
            item &&
            (item.type === 'agent_message' || item.type === 'agentMessage') &&
            type === 'item.completed'
          ) {
            const text = extractTextFromAgentItem(item);
            if (text) {
              completedMessages.set(item.id || `msg_${completedMessages.size}`, text);
            }
          }
          return;
        }

        if (type === 'agent_message_delta' || type === 'item/agentMessage/delta') {
          if (typeof ev.delta === 'string') {
            deltaMessages.push(ev.delta);
          }
          return;
        }

        if (type === 'agent_message' && typeof ev.text === 'string') {
          completedMessages.set(ev.id || `msg_${completedMessages.size}`, ev.text);
          return;
        }

        if (type === 'turn.completed') {
          if (ev.usage) {
            usage = normalizeUsage(ev.usage);
          }
          const rl = normalizeRateLimits(ev.rate_limits ?? ev.rateLimits);
          if (rl) {
            rateLimits = rl;
            this.cachedRateLimits = rl;
          }
          return;
        }

        if (type === 'token_count' || type === 'thread/tokenUsage/updated') {
          const rawUsage = ev.usage ?? ev.tokenUsage?.total ?? ev.tokenUsage?.last ?? ev;
          usage = normalizeUsage(rawUsage);
          return;
        }

        if (type === 'rate_limits' || type === 'account/rateLimits/updated') {
          const rl = normalizeRateLimits(ev);
          if (rl) {
            rateLimits = rl;
            this.cachedRateLimits = rl;
          }
          return;
        }

        if (type === 'turn.failed' || type === 'error') {
          turnFailureInfo = ev.error?.codexErrorInfo ?? ev.codexErrorInfo ?? null;
          turnFailureMessage =
            ev.error?.message || ev.message || turnFailureMessage || 'Codex exec turn failed.';
        }
      };

      const processStdout = (chunk) => {
        stdoutBuffer += chunk.toString('utf8');
        let idx;
        while ((idx = stdoutBuffer.indexOf('\n')) !== -1) {
          const line = stdoutBuffer.slice(0, idx).replace(/\r$/, '').trim();
          stdoutBuffer = stdoutBuffer.slice(idx + 1);
          if (!line) continue;
          try {
            handleEvent(JSON.parse(line));
          } catch {
            if (this.env?.CODEX_DEBUG === '1') {
              process.stderr.write(`[codex-exec] non-JSON stdout line: ${line.slice(0, 200)}\n`);
            }
          }
        }
      };

      if (child.stdout) {
        child.stdout.on('data', processStdout);
      }
      if (child.stderr) {
        child.stderr.on('data', (chunk) => {
          stderrText += chunk.toString('utf8');
          if (stderrText.length > 8192) {
            stderrText = stderrText.slice(-8192);
          }
        });
      }

      if (child.stdin) {
        child.stdin.on('error', () => {
          // Avoid unhandled EPIPE if child exits early.
        });
        child.stdin.write(String(prompt ?? ''));
        child.stdin.end();
      }

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        const wrapped =
          err?.code === 'ENOENT'
            ? new DriverUnavailableError(`Codex CLI binary not found: ${err.message}`, { cause: err })
            : err;
        reject(wrapped);
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;

        // Flush any remaining partial JSON line
        if (stdoutBuffer.trim()) {
          try {
            handleEvent(JSON.parse(stdoutBuffer.trim()));
          } catch {
            // ignore trailing non-JSON
          }
        }
        cleanup();

        const assistantText =
          completedMessages.size > 0
            ? Array.from(completedMessages.values()).join('\n\n').trim()
            : deltaMessages.join('').trim();

        if (entry.interrupted) {
          resolve({
            threadId: entry.threadId,
            assistantText,
            usage,
            rateLimits,
            eventsCount,
            interrupted: true,
            driverUsed: this.name,
          });
          return;
        }

        if (code !== 0 || turnFailureMessage) {
          const combinedErr = [turnFailureMessage, stderrText.trim()]
            .filter(Boolean)
            .join('\n')
            .trim();
          if (isRateLimitSignal(combinedErr, turnFailureInfo)) {
            reject(
              new RateLimitError(combinedErr || 'Codex CLI rate limit reached (429).', {
                details: turnFailureInfo,
              }),
            );
            return;
          }
          reject(
            new Error(
              combinedErr || `codex exec exited with code ${code}.`,
            ),
          );
          return;
        }

        resolve({
          threadId: entry.threadId,
          assistantText,
          usage,
          rateLimits,
          eventsCount,
          interrupted: false,
          driverUsed: this.name,
        });
      });
    });
  }

  async interruptTurn(threadId) {
    if (threadId && this.runsByThread.has(threadId)) {
      const entry = this.runsByThread.get(threadId);
      entry.interrupted = true;
      terminateChild(entry.child);
      return true;
    }
    if (!threadId && this.activeRuns.size === 1) {
      const [entry] = this.activeRuns;
      entry.interrupted = true;
      terminateChild(entry.child);
      return true;
    }
    return false;
  }

  async dispose() {
    for (const entry of this.activeRuns) {
      entry.interrupted = true;
      terminateChild(entry.child);
    }
    this.activeRuns.clear();
    this.runsByThread.clear();
    if (this.loginChild) {
      terminateChild(this.loginChild);
      this.loginChild = null;
    }
  }
}

export function createExecJsonDriver(options = {}) {
  return new ExecJsonDriver(options);
}
