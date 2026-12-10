import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolveCodexCommand, spawnSafe } from '../platform.mjs';
import {
  DriverUnavailableError,
  ProtocolIncompatibleError,
  RateLimitError,
  describeEfforts,
  isRateLimitSignal,
  normalizeRateLimits,
  normalizeUsage,
  readConfiguredDefaultModel,
  summarizeActivityFromItem,
} from './interface.mjs';

export const snapshotDisabledFeatures = ['hooks', 'plugins', 'apps', 'browser_use', 'computer_use', 'multi_agent', 'multi_agent_v2'];
const DEFAULT_CLIENT_INFO = {
  name: 'codex-orchestrator',
  title: 'Codex Orchestrator',
  version: '0.1.0',
};

function parseVersionFromUserAgent(userAgent) {
  if (typeof userAgent !== 'string') return null;
  const match = /\/([0-9]+\.[0-9]+\.[0-9]+[^\s()]*)/.exec(userAgent);
  return match ? match[1] : null;
}

function isThreadNotFoundError(err) {
  const msg = String(err?.message || '');
  return /not found|no such thread|unknown thread|missing rollout|cannot find thread/i.test(msg);
}

function buildSandboxPolicy(sandbox, cwd) {
  if (sandbox === 'read-only') {
    return {
      type: 'readOnly',
      networkAccess: false,
    };
  }
  return {
    type: 'workspaceWrite',
    writableRoots: cwd ? [cwd] : [],
    networkAccess: false,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false,
  };
}

function buildOfflineConfigOverrides({ sandbox, effort, extraPath, env }) {
  const overrides = {
    approval_policy: 'never',
    sandbox_mode: sandbox,
    'sandbox_workspace_write.network_access': false,
    web_search: 'disabled',
  };
  if (effort && effort !== 'auto') {
    overrides.model_reasoning_effort = effort;
  }
  if (extraPath && typeof extraPath === 'string' && extraPath.trim()) {
    const sep = process.platform === 'win32' ? ';' : ':';
    const currentPath = env?.PATH || env?.Path || '';
    overrides['shell_environment_policy.set'] = {
      PATH: currentPath ? `${extraPath}${sep}${currentPath}` : extraPath,
    };
  }
  return overrides;
}

export class AppServerDriver {
  constructor({
    env = process.env,
    spawnFn = spawnSafe,
    resolveCommandFn = resolveCodexCommand,
    clientInfo = DEFAULT_CLIENT_INFO,
    initTimeoutMs = 15000,
    requestTimeoutMs = 30000,
  } = {}) {
    this.name = 'app-server';
    this.env = env;
    this.spawnFn = spawnFn;
    this.resolveCommandFn = resolveCommandFn;
    this.clientInfo = clientInfo;
    this.initTimeoutMs = initTimeoutMs;
    this.requestTimeoutMs = requestTimeoutMs;

    this.child = null;
    this.initialized = false;
    this.initPromise = null;
    this.disposing = false;
    this.version = null;
    this.lastError = null;
    this.cachedRateLimits = null;
    this.nextId = 1;
    this.stdoutBuffer = '';
    this.stderrTail = '';

    this.pendingRequests = new Map(); // id -> { resolve, reject, timer, method }
    this.activeTurns = new Map(); // threadId -> turnContext
    this.threadTotals = new Map(); // threadId -> { inputTokens, cachedInputTokens, outputTokens }
    this.lastLoginResult = null;
  }

  _writeJson(payload) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed || !this.child.stdin.writable) {
      const err = new ProtocolIncompatibleError('codex app-server stdin is not writable.');
      err.isTransportError = true;
      throw err;
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  _sendRequest(method, params, timeoutMs = this.requestTimeoutMs) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pendingRequests.delete(id);
              const err = new Error(`codex app-server request '${method}' timed out after ${timeoutMs}ms.`);
              if (method === 'initialize') {
                err.isInitError = true;
              }
              err.isTransportError = true;
              reject(err);
            }, timeoutMs)
          : null;
      if (timer && typeof timer.unref === 'function') {
        timer.unref();
      }
      this.pendingRequests.set(id, { resolve, reject, timer, method });
      try {
        const msg = { jsonrpc: '2.0', id, method };
        if (params !== undefined) {
          msg.params = params;
        }
        this._writeJson(msg);
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pendingRequests.delete(id);
        reject(err);
      }
    });
  }

  _sendNotification(method, params) {
    const msg = { jsonrpc: '2.0', method };
    if (params !== undefined) {
      msg.params = params;
    }
    this._writeJson(msg);
  }

  _handleStdoutChunk(chunk) {
    this.stdoutBuffer += chunk.toString('utf8');
    let newlineIdx;
    while ((newlineIdx = this.stdoutBuffer.indexOf('\n')) !== -1) {
      const rawLine = this.stdoutBuffer.slice(0, newlineIdx).replace(/\r$/, '').trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIdx + 1);
      if (!rawLine) continue;

      let msg;
      try {
        msg = JSON.parse(rawLine);
      } catch {
        if (this.env?.CODEX_DEBUG === '1') {
          process.stderr.write(`[codex-app-server] non-JSON line ignored: ${rawLine.slice(0, 200)}\n`);
        }
        continue;
      }

      this._dispatchMessage(msg);
    }
  }

  _dispatchMessage(msg) {
    if (!msg || typeof msg !== 'object') return;

    // 1. Response to a client request (codex app-server may omit "jsonrpc": "2.0")
    if (msg.id !== undefined && msg.method === undefined) {
      const pending = this.pendingRequests.get(msg.id);
      if (!pending) return;
      this.pendingRequests.delete(msg.id);
      if (pending.timer) clearTimeout(pending.timer);

      if (msg.error) {
        const rpcCode = msg.error.code;
        const message = msg.error.message || `JSON-RPC error ${rpcCode}`;
        if (rpcCode === -32601) {
          const protoErr = new ProtocolIncompatibleError(
            `codex app-server method '${pending.method}' unsupported (${message})`,
          );
          protoErr.rpcCode = rpcCode;
          pending.reject(protoErr);
          return;
        }
        if (isRateLimitSignal(message, msg.error.data)) {
          pending.reject(new RateLimitError(message, { details: msg.error.data ?? null }));
          return;
        }
        const err = new Error(message);
        err.rpcCode = rpcCode;
        err.data = msg.error.data;
        pending.reject(err);
        return;
      }

      pending.resolve(msg.result);
      return;
    }

    // 2. Server-initiated request (must reply so the server never deadlocks)
    if (msg.id !== undefined && typeof msg.method === 'string') {
      this._handleServerRequest(msg);
      return;
    }

    // 3. Server notification
    if (typeof msg.method === 'string') {
      this._handleNotification(msg.method, msg.params || {});
    }
  }

  _handleServerRequest(msg) {
    const { id, method } = msg;
    try {
      if (
        method === 'item/commandExecution/requestApproval' ||
        method === 'item/fileChange/requestApproval' ||
        method === 'applyPatchApproval' ||
        method === 'execCommandApproval'
      ) {
        this._writeJson({ jsonrpc: '2.0', id, result: { decision: 'decline' } });
        return;
      }
      this._writeJson({
        jsonrpc: '2.0',
        id,
        error: {
          code: -32601,
          message: `Headless offline worker declined server request '${method}'.`,
        },
      });
    } catch {
      // Ignore write failures during shutdown.
    }
  }

  _handleNotification(method, params) {
    if (method === 'account/rateLimits/updated') {
      const normalized = normalizeRateLimits(params);
      if (normalized) {
        this.cachedRateLimits = normalized;
        for (const ctx of this.activeTurns.values()) {
          ctx.rateLimits = normalized;
        }
      }
      return;
    }

    if (method === 'account/login/completed') {
      this.lastLoginResult = {
        loginId: params.loginId ?? null,
        success: Boolean(params.success),
        error: params.error ?? null,
      };
      return;
    }

    const threadId = params.threadId ?? params.thread_id ?? null;
    const ctx = threadId ? this.activeTurns.get(threadId) : null;
    if (!ctx) return;

    ctx.eventsCount += 1;
    if (typeof ctx.onEvent === 'function') {
      try {
        ctx.onEvent({ type: method, params });
      } catch {
        // Never let observer callback crash RPC dispatch.
      }
    }

    if (method === 'turn/started') {
      if (params.turn?.id && !ctx.turnId) {
        ctx.turnId = params.turn.id;
        if (ctx.pendingInterrupt) void this.interruptTurn(threadId);
      }
      ctx.emitActivity({ phase: 'starting', liveActivity: 'Starting Codex turn' });
      return;
    }

    if (method === 'thread/tokenUsage/updated') {
      const tokenUsage = params.tokenUsage ?? params.token_usage ?? params;
      const totalRaw = tokenUsage?.total ?? null;
      const lastRaw = tokenUsage?.last ?? null;
      if (totalRaw) {
        const total = normalizeUsage(totalRaw);
        this.threadTotals.set(threadId, total);
        const base = ctx.baselineTotal;
        if (total.inputTokens >= base.inputTokens) {
          ctx.usage = {
            inputTokens: Math.max(0, total.inputTokens - base.inputTokens),
            cachedInputTokens: Math.max(0, total.cachedInputTokens - base.cachedInputTokens),
            outputTokens: Math.max(0, total.outputTokens - base.outputTokens),
          };
        } else {
          ctx.usage = total;
        }
      } else if (lastRaw) {
        ctx.usage = normalizeUsage(lastRaw);
      }
      return;
    }

    if (method === 'item/started') {
      const act = summarizeActivityFromItem(params.item);
      if (act) ctx.emitActivity(act);
      return;
    }

    if (method === 'item/completed') {
      const item = params.item;
      if (item && (item.type === 'agentMessage' || item.type === 'agent_message')) {
        if (typeof item.text === 'string' && item.text.length > 0) {
          const key = item.id || `msg_${ctx.completedMessages.size}`;
          ctx.completedMessages.set(key, item.text);
        }
      }
      const act = summarizeActivityFromItem(item);
      if (act) ctx.emitActivity(act);
      return;
    }

    if (method === 'item/agentMessage/delta') {
      const key = params.itemId || 'default';
      const prev = ctx.deltaByItemId.get(key) || '';
      ctx.deltaByItemId.set(key, prev + (params.delta || ''));
      return;
    }

    if (method === 'item/reasoning/summaryTextDelta') {
      if (typeof params.delta === 'string' && params.delta.trim()) {
        ctx.reasoningBuffer = (ctx.reasoningBuffer || '') + params.delta;
        const lines = ctx.reasoningBuffer
          .split(/\r?\n/)
          .map((l) => l.replace(/^\*\*|\*\*$/g, '').trim())
          .filter(Boolean);
        if (lines.length > 0) {
          ctx.emitActivity({
            phase: 'thinking',
            liveActivity: lines[lines.length - 1].slice(0, 72),
          });
        }
      }
      return;
    }

    if (method === 'error') {
      const turnErr = params.error || {};
      ctx.lastTurnError = turnErr;
      if (isRateLimitSignal(turnErr, turnErr.codexErrorInfo)) {
        ctx.rateLimitTriggered = new RateLimitError(
          turnErr.message || 'Codex rate limit reached (429).',
          { details: turnErr },
        );
      }
      return;
    }

    if (method === 'turn/completed') {
      const turn = params.turn || {};
      if (ctx.turnId && turn.id && turn.id !== ctx.turnId) {
        return;
      }
      this._finishTurn(threadId, ctx, turn);
    }
  }

  _finishTurn(threadId, ctx, turn) {
    this.activeTurns.delete(threadId);
    if (ctx.cleanupAbort) ctx.cleanupAbort();

    // Extract final assistant text
    const itemTexts = [];
    if (Array.isArray(turn.items)) {
      for (const item of turn.items) {
        if (
          item &&
          (item.type === 'agentMessage' || item.type === 'agent_message') &&
          typeof item.text === 'string' &&
          item.text.trim()
        ) {
          itemTexts.push(item.text);
        }
      }
    }

    let assistantText = '';
    if (itemTexts.length > 0) {
      assistantText = itemTexts.join('\n\n').trim();
    } else if (ctx.completedMessages.size > 0) {
      assistantText = Array.from(ctx.completedMessages.values()).join('\n\n').trim();
    } else if (ctx.deltaByItemId.size > 0) {
      assistantText = Array.from(ctx.deltaByItemId.values()).join('\n\n').trim();
    }

    const status = turn.status || 'completed';
    if (status === 'interrupted' || ctx.interrupted) {
      ctx.resolve({
        threadId,
        assistantText,
        usage: ctx.usage,
        rateLimits: ctx.rateLimits || this.cachedRateLimits,
        eventsCount: ctx.eventsCount,
        interrupted: true,
        driverUsed: this.name,
      });
      return;
    }

    if (status === 'failed') {
      const turnErr = turn.error || ctx.lastTurnError || null;
      if (ctx.rateLimitTriggered) {
        ctx.reject(ctx.rateLimitTriggered);
        return;
      }
      if (turnErr && isRateLimitSignal(turnErr, turnErr.codexErrorInfo)) {
        ctx.reject(
          new RateLimitError(turnErr.message || 'Codex rate limit reached (429).', {
            details: turnErr,
          }),
        );
        return;
      }
      const err = new Error(turnErr?.message || 'Codex app-server turn failed.');
      err.turnError = turnErr;
      ctx.reject(err);
      return;
    }

    ctx.resolve({
      threadId,
      assistantText,
      usage: ctx.usage,
      rateLimits: ctx.rateLimits || this.cachedRateLimits,
      eventsCount: ctx.eventsCount,
      interrupted: false,
      driverUsed: this.name,
    });
  }

  _handleProcessExit(exitCode, signal, spawnErr = null) {
    const reason =
      spawnErr?.message ||
      `codex app-server exited (code=${exitCode}, signal=${signal})${
        this.stderrTail ? `: ${this.stderrTail.trim().slice(-300)}` : ''
      }`;
    this.child = null;
    this.initialized = false;
    this.initPromise = null;
    if (!this.disposing) {
      this.lastError = reason;
    }

    const exitErr =
      spawnErr?.code === 'ENOENT'
        ? new DriverUnavailableError(`Codex CLI binary not found: ${spawnErr.message}`, { cause: spawnErr })
        : new ProtocolIncompatibleError(reason, { cause: spawnErr });
    exitErr.isTransportError = true;
    if (spawnErr?.code) exitErr.code = spawnErr.code;

    for (const [id, pending] of this.pendingRequests.entries()) {
      this.pendingRequests.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      if (pending.method === 'initialize') exitErr.isInitError = true;
      pending.reject(exitErr);
    }

    for (const [tid, ctx] of this.activeTurns.entries()) {
      this.activeTurns.delete(tid);
      if (ctx.cleanupAbort) ctx.cleanupAbort();
      if (ctx.interrupted) {
        ctx.resolve({
          threadId: tid,
          assistantText: Array.from(ctx.completedMessages.values()).join('\n\n').trim(),
          usage: ctx.usage,
          rateLimits: ctx.rateLimits || this.cachedRateLimits,
          eventsCount: ctx.eventsCount,
          interrupted: true,
          driverUsed: this.name,
        });
      } else if (ctx.rateLimitTriggered) {
        ctx.reject(ctx.rateLimitTriggered);
      } else {
        ctx.reject(exitErr);
      }
    }
  }

  async ensureInitialized() {
    if (this.initialized && this.child && !this.child.killed) {
      return;
    }
    if (this.initPromise) {
      return this.initPromise;
    }

    this.initPromise = (async () => {
      this.disposing = false;
      this.stdoutBuffer = '';
      this.stderrTail = '';

      let resolved;
      try {
        resolved = this.resolveCommandFn(this.env);
      } catch (err) {
        const unavail = new DriverUnavailableError(err?.message || 'Unable to resolve codex command.', {
          cause: err,
        });
        unavail.isInitError = true;
        this.initPromise = null;
        throw unavail;
      }

      const fullArgs = [...(resolved.baseArgs || []), 'app-server', '--stdio'];
      if (this.env.CODEX_GATEWAY_READ_ONLY === '1') {
        if (resolved.useShell) throw new Error('Snapshot reviews require a directly executable Codex CLI.');
        fullArgs.push('--strict-config', '-c', 'mcp_servers={}');
        for (const feature of snapshotDisabledFeatures) fullArgs.push('--disable', feature);
      }
      const spawnOpts = {
        env: this.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      };
      if (resolved.useShell) {
        spawnOpts.shell = true;
      }

      let child;
      try {
        child = this.spawnFn(resolved.command, fullArgs, spawnOpts);
      } catch (err) {
        const unavail = new DriverUnavailableError(err?.message || 'Failed to spawn codex app-server.', {
          cause: err,
        });
        unavail.isInitError = true;
        this.initPromise = null;
        throw unavail;
      }

      this.child = child;

      if (child.stdout) {
        child.stdout.on('data', (chunk) => this._handleStdoutChunk(chunk));
      }
      if (child.stderr) {
        child.stderr.on('data', (chunk) => {
          const text = chunk.toString('utf8');
          this.stderrTail = (this.stderrTail + text).slice(-4096);
          if (this.env?.CODEX_DEBUG === '1') {
            process.stderr.write(`[codex-app-server:stderr] ${text}`);
          }
        });
      }

      child.on('error', (err) => {
        this._handleProcessExit(null, null, err);
      });
      child.on('exit', (code, signal) => {
        if (this.child === child) {
          this._handleProcessExit(code, signal);
        }
      });

      try {
        const res = await this._sendRequest(
          'initialize',
          {
            clientInfo: this.clientInfo,
            capabilities: {
              experimentalApi: this.env.CODEX_GATEWAY_READ_ONLY === '1',
              requestAttestation: false,
            },
          },
          this.initTimeoutMs,
        );
        this.version = parseVersionFromUserAgent(res?.userAgent) || this.version;
        this._sendNotification('initialized');
        this.initialized = true;
        this.lastError = null;
      } catch (err) {
        err.isInitError = true;
        this.lastError = err.message;
        this.initPromise = null;
        await this.dispose();
        throw err;
      }
    })();

    return this.initPromise;
  }

  async getStatus() {
    await this.ensureInitialized();
    return {
      active: this.name,
      status: 'ready',
      version: this.version,
      lastError: this.lastError,
    };
  }

  async getAuthStatus() {
    await this.ensureInitialized();
    const res = await this._sendRequest('account/read', {});
    const account = res?.account ?? null;
    if (account) {
      return {
        signedIn: true,
        mode: account.type || 'chatgpt',
        accountEmail: account.email ?? null,
      };
    }
    if (res?.requiresOpenaiAuth === false) {
      return {
        signedIn: true,
        mode: 'none',
        accountEmail: null,
      };
    }
    return {
      signedIn: false,
      mode: null,
      accountEmail: null,
    };
  }

  async startLogin({ deviceCode = false } = {}) {
    await this.ensureInitialized();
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

    const attempt = async (type) => this._sendRequest('account/login/start', { type });
    let res;
    if (deviceCode) {
      res = await attempt('chatgptDeviceCode');
    } else {
      try {
        res = await attempt('chatgpt');
      } catch (err) {
        // If browser OAuth flow cannot start (e.g., headless server), try device code flow.
        if (err instanceof ProtocolIncompatibleError) throw err;
        res = await attempt('chatgptDeviceCode');
      }
    }

    if (res?.type === 'chatgptDeviceCode') {
      return {
        started: true,
        alreadySignedIn: false,
        authUrl: res.verificationUrl ?? null,
        deviceCode: res.userCode ?? null,
        message: 'Open the verification URL and enter the one-time device code to sign in.',
      };
    }

    return {
      started: true,
      alreadySignedIn: false,
      authUrl: res?.authUrl ?? null,
      deviceCode: null,
      message: 'Open the ChatGPT sign-in URL in your browser to complete authentication.',
    };
  }

  async listModels() {
    await this.ensureInitialized();
    const available = [];
    let cursor = null;
    let pages = 0;

    while (pages < 5) {
      pages += 1;
      const params = { includeHidden: false };
      if (cursor) params.cursor = cursor;
      const res = await this._sendRequest('model/list', params);
      const items = Array.isArray(res?.data) ? res.data : [];
      for (const m of items) {
        if (m.hidden) continue;
        const id = m.model || m.id;
        if (!id) continue;
        available.push({
          id,
          label: m.displayName || id,
          isDefault: Boolean(m.isDefault),
          defaultReasoningEffort: typeof m.defaultReasoningEffort === 'string' ? m.defaultReasoningEffort : null,
          supportedEfforts: describeEfforts(m.supportedReasoningEfforts),
        });
      }
      cursor = res?.nextCursor || null;
      if (!cursor) break;
    }

    let configuredDefault = null;
    try {
      const cfgRes = await this._sendRequest('config/read', {});
      configuredDefault = cfgRes?.config?.model || null;
    } catch {
      configuredDefault = readConfiguredDefaultModel(this.env);
    }

    const defaultModel =
      configuredDefault ||
      available.find((m) => m.isDefault)?.id ||
      available[0]?.id ||
      null;

    return { available, defaultModel };
  }

  async getRateLimits() {
    await this.ensureInitialized();
    try {
      const res = await this._sendRequest('account/rateLimits/read', {
        excludeResetCreditDetails: true,
      });
      const normalized = normalizeRateLimits(res);
      if (normalized) {
        this.cachedRateLimits = normalized;
      }
      return normalized;
    } catch (err) {
      if (err instanceof ProtocolIncompatibleError) {
        throw err;
      }
      // Signed-out accounts return -32600; fall back cleanly to cached snapshot or null.
      return this.cachedRateLimits;
    }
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
    if (restrictedReadOnly && this.env.CODEX_GATEWAY_READ_ONLY !== '1') {
      const isolated = new AppServerDriver({
        env: { ...this.env, CODEX_GATEWAY_READ_ONLY: '1' },
        spawnFn: this.spawnFn, resolveCommandFn: this.resolveCommandFn, clientInfo: this.clientInfo,
        initTimeoutMs: this.initTimeoutMs, requestTimeoutMs: this.requestTimeoutMs,
      });
      try { return await isolated.runTurn({ cwd, prompt, model, effort, signal, onEvent, onActivity }); }
      finally { await isolated.dispose(); }
    }
    const restricted = this.env.CODEX_GATEWAY_READ_ONLY === '1';
    if (restricted && (!cwd || !path.isAbsolute(cwd))) throw new Error('A snapshot directory is required.');
    await this.ensureInitialized();

    const resolvedSandbox = sandbox === 'read-only' ? 'read-only' : 'workspace-write';
    const sandboxPolicy = buildSandboxPolicy(resolvedSandbox, cwd);
    const configOverrides = buildOfflineConfigOverrides({
      sandbox: resolvedSandbox,
      effort,
      extraPath,
      env: this.env,
    });

    let threadRes;
    const profile = restricted && `gateway-${randomUUID()}`;
    if (restricted) {
      // Legacy SandboxPolicy.readOnly permits host reads. Select a named profile at both boundaries.
      delete configOverrides.sandbox_mode;
      threadRes = await this._sendRequest('thread/start', {
        cwd, model, approvalPolicy: 'never', ephemeral: true, permissions: profile,
        config: {
          ...configOverrides,
          permissions: { [profile]: { filesystem: { [cwd]: 'read' }, network: { enabled: false } } },
          default_permissions: profile,
        },
      });
      if (threadRes?.activePermissionProfile?.id !== profile) {
        throw new Error('Codex did not activate the gateway snapshot permission profile.');
      }
    } else if (threadId) {
      try {
        threadRes = await this._sendRequest('thread/resume', {
          threadId,
          cwd,
          model: model || null,
          approvalPolicy: 'never',
          sandbox: resolvedSandbox,
          config: configOverrides,
          excludeTurns: true,
        });
      } catch (err) {
        if (err instanceof ProtocolIncompatibleError || isRateLimitSignal(err)) {
          throw err;
        }
        if (isThreadNotFoundError(err)) {
          threadRes = await this._sendRequest('thread/start', {
            cwd,
            model: model || null,
            approvalPolicy: 'never',
            sandbox: resolvedSandbox,
            config: configOverrides,
          });
        } else {
          throw err;
        }
      }
    } else {
      threadRes = await this._sendRequest('thread/start', {
        cwd,
        model: model || null,
        approvalPolicy: 'never',
        sandbox: resolvedSandbox,
        config: configOverrides,
      });
    }

    const resolvedThreadId = threadRes?.thread?.id || threadRes?.threadId || threadId;
    if (!resolvedThreadId) {
      throw new ProtocolIncompatibleError('codex app-server did not return a thread id.');
    }

    const baselineTotal = this.threadTotals.get(resolvedThreadId) || {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
    };

    return await new Promise((resolve, reject) => {
      const ctx = {
        threadId: resolvedThreadId,
        turnId: null,
        pendingInterrupt: false,
        interrupted: false,
        baselineTotal: { ...baselineTotal },
        usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
        rateLimits: this.cachedRateLimits,
        eventsCount: 0,
        completedMessages: new Map(),
        deltaByItemId: new Map(),
        reasoningBuffer: '',
        lastTurnError: null,
        rateLimitTriggered: null,
        onEvent,
        emitActivity: (act) => {
          if (typeof onActivity === 'function' && act) {
            try {
              onActivity(act);
            } catch {
              // ignore observer errors
            }
          }
        },
        resolve,
        reject,
        cleanupAbort: null,
      };

      this.activeTurns.set(resolvedThreadId, ctx);
      if (signal) {
        const onAbort = () => {
          ctx.interrupted = true;
          this.interruptTurn(resolvedThreadId).catch(() => {});
        };
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
          ctx.cleanupAbort = () => signal.removeEventListener('abort', onAbort);
        }
      }

      const turnParams = {
        threadId: resolvedThreadId,
        input: [{ type: 'text', text: String(prompt ?? ''), text_elements: [] }],
        cwd,
        approvalPolicy: 'never',
        ...(restricted ? { permissions: profile } : { sandboxPolicy }),
      };
      if (model) {
        turnParams.model = model;
      }
      if (effort && effort !== 'auto') {
        turnParams.effort = effort;
      }

      this._sendRequest('turn/start', turnParams, restricted ? 0 : this.requestTimeoutMs)
        .then((turnRes) => {
          const startedTurn = turnRes?.turn || {};
          if (startedTurn.id) {
            ctx.turnId = startedTurn.id;
          }
          // If turn/start returned an already-terminal turn (unlikely, defensive)
          if (
            startedTurn.status === 'completed' ||
            startedTurn.status === 'failed' ||
            startedTurn.status === 'interrupted'
          ) {
            if (this.activeTurns.get(resolvedThreadId) === ctx) {
              this._finishTurn(resolvedThreadId, ctx, startedTurn);
            }
            return;
          }
          if (ctx.pendingInterrupt && ctx.turnId) {
            this._sendRequest('turn/interrupt', {
              threadId: resolvedThreadId,
              turnId: ctx.turnId,
            }).catch(() => {});
          }
        })
        .catch((err) => {
          if (this.activeTurns.get(resolvedThreadId) === ctx) {
            this.activeTurns.delete(resolvedThreadId);
            if (ctx.cleanupAbort) ctx.cleanupAbort();
            reject(err);
          }
        });
    });
  }

  async interruptTurn(threadId) {
    const ctx = threadId ? this.activeTurns.get(threadId) : null;
    if (!ctx) return false;
    ctx.interrupted = true;
    if (!ctx.turnId) {
      ctx.pendingInterrupt = true;
      return true;
    }
    try {
      await this._sendRequest('turn/interrupt', {
        threadId,
        turnId: ctx.turnId,
      });
      return true;
    } catch {
      return false;
    }
  }

  async dispose() {
    this.disposing = true;
    const child = this.child;
    this.child = null;
    this.initialized = false;
    this.initPromise = null;

    for (const [id, pending] of this.pendingRequests.entries()) {
      this.pendingRequests.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new Error('codex app-server driver disposed.'));
    }

    if (!child) return;

    try {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.end();
      }
    } catch {
      // ignore
    }

    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolve();
      };
      child.once('exit', done);
      const killTimer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // ignore
        }
        done();
      }, 1500);
      if (typeof killTimer.unref === 'function') {
        killTimer.unref();
      }
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    });
  }
}

export function createAppServerDriver(options = {}) {
  return new AppServerDriver(options);
}
