import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MODEL_TOOLS = new Set([
  'codex_run',
  'codex_dispatch',
  'codex_collect',
  'codex_review',
  'codex_manage',
]);

export const UI_TOOLS = new Set([
  'codex_ui_open',
  'app_get_state',
  'app_set_preferences',
  'app_auth_login',
  'app_control',
]);

const CODEX_SERVER_NAMES = new Set([
  'bridge',
  'codex-orchestrator_bridge',
  'codex-bridge',
  'codex-orchestrator_codex-bridge',
]);

export function resolvePluginDataDir(env = process.env) {
  if (env.PLUGIN_DATA && env.PLUGIN_DATA.trim()) {
    return path.resolve(env.PLUGIN_DATA.trim());
  }
  return path.join(os.homedir(), '.gemini', 'config', 'plugins-data', 'codex-orchestrator');
}

export function sanitizeId(id) {
  const raw = String(id || 'default').trim();
  const safe = raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  if (!safe || safe === '.' || safe === '..') {
    return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
  }
  return safe;
}

export function getSessionFilePath(dataDir, conversationId) {
  return path.join(dataDir, 'sessions', `${sanitizeId(conversationId)}.json`);
}

export function getLastToolMarkerPath(dataDir, conversationId) {
  return path.join(dataDir, 'sessions', `${sanitizeId(conversationId)}.last-tool.json`);
}

export function getActiveJobsFilePath(dataDir, conversationId) {
  return path.join(dataDir, 'active-jobs', `${sanitizeId(conversationId)}.json`);
}

export async function readStdinJson() {
  if (process.stdin.isTTY) {
    return {};
  }
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    return {};
  }
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

export function writeOutput(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

export function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) {
      return null;
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) {
      return null;
    }
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function writeAtomicJsonSync(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const body = `${JSON.stringify(data, null, 2)}\n`;
  fs.writeFileSync(tmpPath, body, 'utf8');
  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
        try {
          fs.copyFileSync(tmpPath, filePath);
          fs.unlinkSync(tmpPath);
          return;
        } catch {
          // retry
        }
      } else {
        break;
      }
    }
  }
  try {
    if (fs.existsSync(tmpPath)) {
      fs.unlinkSync(tmpPath);
    }
  } catch {
    // ignore cleanup error
  }
  if (lastErr) {
    throw lastErr;
  }
}

export function isCodexServerName(serverName) {
  if (!serverName || typeof serverName !== 'string') {
    return false;
  }
  const normalized = serverName.trim().toLowerCase();
  return (
    CODEX_SERVER_NAMES.has(normalized) ||
    normalized.endsWith('_bridge') ||
    normalized.endsWith('/bridge') ||
    normalized.endsWith('_codex-bridge') ||
    normalized.endsWith('/codex-bridge')
  );
}

function normalizeDirectToolName(rawName) {
  if (!rawName || typeof rawName !== 'string') {
    return '';
  }
  const name = rawName.trim();
  if (MODEL_TOOLS.has(name) || UI_TOOLS.has(name)) {
    return name;
  }
  // Handle possible plugin/server prefixed tool names such as:
  // mcp_codex-bridge_codex_dispatch, codex-orchestrator_codex-bridge__codex_run
  for (const candidate of [...MODEL_TOOLS, ...UI_TOOLS]) {
    if (name.endsWith(`_${candidate}`) || name.endsWith(`:${candidate}`) || name.endsWith(`/${candidate}`)) {
      return candidate;
    }
  }
  return name;
}

function parseMaybeJsonObject(val) {
  if (!val) {
    return {};
  }
  if (typeof val === 'object' && !Array.isArray(val)) {
    return val;
  }
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      return {};
    }
  }
  return {};
}

/**
 * Inspects a PreToolUse / PostToolUse hook payload to determine whether it
 * targets `codex-bridge` (either directly or wrapped inside `call_mcp_tool`).
 */
export function extractCodexToolCall(payload) {
  const toolCall = payload?.toolCall;
  if (!toolCall || typeof toolCall !== 'object') {
    return { isCodexPluginTool: false, toolName: '', toolArgs: {}, category: 'other' };
  }

  const rawName = String(toolCall.name || '').trim();
  const rawArgs = parseMaybeJsonObject(toolCall.args ?? toolCall.arguments);

  if (rawName === 'call_mcp_tool') {
    const serverName = String(
      rawArgs.ServerName ?? rawArgs.serverName ?? rawArgs.server_name ?? ''
    ).trim();
    const innerToolName = String(
      rawArgs.ToolName ?? rawArgs.toolName ?? rawArgs.tool_name ?? ''
    ).trim();
    const innerArgs = parseMaybeJsonObject(
      rawArgs.Arguments ?? rawArgs.arguments ?? rawArgs.args
    );

    if (!isCodexServerName(serverName)) {
      return { isCodexPluginTool: false, toolName: innerToolName || rawName, toolArgs: innerArgs, category: 'other' };
    }

    const normalized = normalizeDirectToolName(innerToolName);
    if (UI_TOOLS.has(normalized) || normalized.startsWith('app_')) {
      return { isCodexPluginTool: true, toolName: normalized, toolArgs: innerArgs, category: 'ui' };
    }
    if (MODEL_TOOLS.has(normalized)) {
      return { isCodexPluginTool: true, toolName: normalized, toolArgs: innerArgs, category: 'model' };
    }
    return { isCodexPluginTool: true, toolName: normalized, toolArgs: innerArgs, category: 'other' };
  }

  const normalized = normalizeDirectToolName(rawName);
  if (UI_TOOLS.has(normalized)) {
    return { isCodexPluginTool: true, toolName: normalized, toolArgs: rawArgs, category: 'ui' };
  }
  if (MODEL_TOOLS.has(normalized)) {
    return { isCodexPluginTool: true, toolName: normalized, toolArgs: rawArgs, category: 'model' };
  }
  if ((rawName.includes('codex-bridge') || rawName.includes('codex-orchestrator_bridge')) && normalized.startsWith('app_')) {
    return { isCodexPluginTool: true, toolName: normalized, toolArgs: rawArgs, category: 'ui' };
  }

  return { isCodexPluginTool: false, toolName: rawName, toolArgs: rawArgs, category: 'other' };
}

/**
 * Normalizes active-jobs file contents (array, { jobs: [] }, or object map) into an array of jobs.
 */
export function readActiveJobsList(dataDir, conversationId) {
  const filePath = getActiveJobsFilePath(dataDir, conversationId);
  const raw = readJsonSafe(filePath);
  if (!raw) {
    return [];
  }
  if (Array.isArray(raw)) {
    return raw;
  }
  if (Array.isArray(raw.jobs)) {
    return raw.jobs;
  }
  if (typeof raw === 'object') {
    return Object.values(raw).filter((v) => v && typeof v === 'object' && v.jobId);
  }
  return [];
}
