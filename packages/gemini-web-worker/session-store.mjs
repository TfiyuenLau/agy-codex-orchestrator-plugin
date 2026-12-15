import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isUtf8 } from 'node:buffer';

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify(value, null, 2), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function formatSessionTitle(taskNumber, requirementTitle) {
  const clean = requirementTitle.replace(/[\p{Cc}\p{Cf}<>:"/\\|?*\s]+/gu, ' ').trim();
  return '[AGY #' + String(taskNumber).padStart(3, '0') + '] ' +
    (Array.from(clean).slice(0, 48).join('').trim() || 'Untitled');
}

function redact(text) {
  return text
    .replace(/-----BEGIN [^-\r\n]+-----[\s\S]*?(?:-----END [^-\r\n]+-----|$)/g, '[redacted]')
    .replace(/(\bBearer\s+)[^\s"',;]+/gi, '$1[redacted]')
    .replace(/(?:sk-|ghp_|AIza)[\w.-]+/g, '[redacted]')
    .replace(/(\b(?:[\w.-]*[_-])?(?:key|token|secret|password|apiKey|accessToken)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n]+)/gi, '$1[redacted]');
}

const sensitive = /(?:^\.git|^\.env|^\.ssh|^\.aws|secret|credential|password|token|key|\.pem|\.pfx|\.p12|^id_(?:rsa|ed25519)|\.(?:png|jpe?g|gif|pdf|zip|exe|bin|wasm)$)/i;

export function packReadOnlyContext(cwd, contextFiles = []) {
  const root = fs.realpathSync(cwd);
  let packed = '';
  let remaining = 65536;
  for (const name of contextFiles) {
    const parts = name.split(/[\\/]/);
    if (!name || path.win32.isAbsolute(name) || /[:\x00-\x1f]/.test(name) ||
        parts.some(p => /^\.\.[ .]*$/.test(p))) {
      throw new Error('Expected a workspace-relative path without traversal');
    }
    if (parts.some(p => sensitive.test(p))) continue;
    let file = root;
    let stat;
    for (const part of parts) {
      file = path.join(file, part);
      stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink()) break;
    }
    if (!stat?.isFile() || stat.size > 32768 || stat.size > remaining) continue;
    const bytes = fs.readFileSync(file);
    if (bytes.length > 32768 || !isUtf8(bytes)) continue;
    const source = bytes.toString('utf8');
    if (/[\x00-\x08\x0e-\x1f]/.test(source)) continue;
    const section = '\n\n--- ' + redact(name) + ' ---\n' + redact(source);
    const cost = Math.max(bytes.length, Buffer.byteLength(section));
    if (cost > remaining) continue;
    packed += section;
    remaining -= cost;
  }
  return packed;
}

export function createWebSessionStore(dataDir) {
  const file = path.join(dataDir, 'gemini-web', 'sessions.json');
  const load = () => readJson(file, { nextNumber: 1, sessions: {} });
  const key = (s) => JSON.stringify([s.conversationId, s.scopeKey]);
  function jobFile(id) {
    if (!/^[\w-]{1,128}$/.test(id)) throw new Error('Invalid jobId');
    return path.join(dataDir, 'jobs', id + '.json');
  }
  function allocateOrReuseSession({ conversationId = 'default', scopeKey, requirementTitle }) {
    const state = load();
    const id = key({ conversationId, scopeKey });
    if (state.sessions[id]?.url) return state.sessions[id];
    const taskNumber = state.nextNumber++;
    const session = { taskNumber, title: formatSessionTitle(taskNumber, requirementTitle),
      url: null, scopeKey, conversationId, updatedAt: new Date().toISOString() };
    state.sessions[id] = session;
    writeJson(file, state);
    return session;
  }
  function saveSession(session, url = session.url) {
    const state = load();
    const id = key(session);
    if (state.sessions[id]?.taskNumber !== session.taskNumber) return;
    state.sessions[id] = { ...session, url, updatedAt: new Date().toISOString() };
    writeJson(file, state);
  }
  function listSessions({ conversationId, limit = Infinity } = {}) {
    return Object.values(load().sessions)
      .filter(s => conversationId === undefined || s.conversationId === conversationId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.taskNumber - a.taskNumber)
      .slice(0, limit);
  }
  return { allocateOrReuseSession, saveSession, listSessions, packReadOnlyContext, formatSessionTitle,
    writeJobState: (id, payload) => writeJson(jobFile(id), payload),
    readJobState: id => readJson(jobFile(id), null) };
}
