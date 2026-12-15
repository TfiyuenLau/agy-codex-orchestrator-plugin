#!/usr/bin/env node
/**
 * Cross-platform zero-dependency lifecycle manager for the `codex-orchestrator`
 * Antigravity plugin (Windows / WSL / Linux / macOS, Node >= 20, pure ESM).
 *
 * Supports both an interactive monochrome TUI menu (no subcommand in a TTY)
 * and scriptable non-interactive CLI subcommands (`install`, `update`,
 * `uninstall`, `status`, `doctor`).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

export const DEFAULT_PLUGIN_NAME = 'codex-orchestrator';
export const DEFAULT_MCP_SERVER_NAME = 'codex-orchestrator_bridge';
export const META_FILENAME = '.install-meta.json';

const CLI_COMMANDS = ['agy-orch', 'codex-orch'];
const isWindows = process.platform === 'win32';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, '..');

// --- ANSI / Formatting helpers (0 emojis, respects NO_COLOR) ---
function createPalette(useColor) {
  const wrap = (open, close) => (s) => (useColor ? `\x1b[${open}m${s}\x1b[${close}m` : String(s));
  return {
    bold: wrap('1', '22'),
    dim: wrap('2', '22'),
    green: wrap('32', '39'),
    yellow: wrap('33', '39'),
    red: wrap('31', '39'),
    cyan: wrap('36', '39'),
  };
}

function getPalette() {
  const noColor =
    'NO_COLOR' in process.env ||
    process.env.TERM === 'dumb' ||
    !process.stdout.isTTY;
  return createPalette(!noColor);
}

// --- Path & FS utilities ---
export function getDefaultPaths(sourceDir = REPO_ROOT) {
  const home = os.homedir();
  return {
    sourceDir: path.resolve(sourceDir),
    targetDir: path.join(home, '.gemini', 'config', 'plugins', DEFAULT_PLUGIN_NAME),
    pluginsJsonPath: path.join(home, '.gemini', 'config', 'plugins.json'),
    dataDirs: [
      path.join(home, '.gemini', 'antigravity', 'plugin_data', DEFAULT_PLUGIN_NAME),
      path.join(home, '.gemini', 'config', 'plugins-data', DEFAULT_PLUGIN_NAME),
    ],
  };
}

function normalizeForCompare(p) {
  const resolved = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return isWindows ? resolved.toLowerCase() : resolved;
}

function toPosixDisplayPath(p) {
  return path.resolve(p).replace(/\\/g, '/');
}

function readJsonSafe(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeAtomicJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, serialized, 'utf8');
    try {
      fs.renameSync(tmpPath, filePath);
    } catch {
      fs.copyFileSync(tmpPath, filePath);
      fs.rmSync(tmpPath, { force: true });
    }
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}

function safeLstat(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function removePathSafe(targetPath) {
  const stat = safeLstat(targetPath);
  if (!stat) return false;

  if (stat.isSymbolicLink()) {
    try {
      fs.unlinkSync(targetPath);
    } catch {
      fs.rmSync(targetPath, { force: true });
    }
    return true;
  }

  // Safely unlink any nested symlinks/junctions before recursive deletion
  if (stat.isDirectory()) {
    const stack = [targetPath];
    while (stack.length > 0) {
      const current = stack.pop();
      let entries;
      try {
        entries = fs.readdirSync(current);
      } catch {
        continue;
      }
      for (const name of entries) {
        const full = path.join(current, name);
        const st = safeLstat(full);
        if (!st) continue;
        if (st.isSymbolicLink()) {
          try {
            fs.unlinkSync(full);
          } catch {
            fs.rmSync(full, { force: true });
          }
        } else if (st.isDirectory()) {
          stack.push(full);
        }
      }
    }
  }

  fs.rmSync(targetPath, { recursive: true, force: true });
  return true;
}

function walkFilesRelative(baseDir, subDir, relPrefix = '') {
  const absDir = path.join(baseDir, subDir);
  if (!fs.existsSync(absDir)) return [];
  const results = [];

  function walk(dir, prefix) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === '.DS_Store' || entry.name === 'Thumbs.db') continue;
      if (entry.name.endsWith('.tmp') || entry.name.endsWith('.log')) continue;
      const full = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        results.push(rel);
      }
    }
  }

  walk(absDir, relPrefix || subDir.replace(/\\/g, '/'));
  return results;
}

/**
 * Returns the exact sorted list of runtime relative POSIX paths to stage in copy mode.
 * Excludes bridge/test/, bridge/ui/src/, .git/, scripts/, node_modules/.
 */
export function collectRuntimeFiles(sourceDir = REPO_ROOT) {
  const root = path.resolve(sourceDir);
  const files = new Set();

  // Top-level runtime files
  for (const name of ['plugin.json', 'mcp_config.json', 'hooks.json', 'README.md']) {
    if (fs.existsSync(path.join(root, name))) {
      files.add(name);
    }
  }

  // Runtime top-level directories
  for (const dirName of ['assets', 'skills', 'agents']) {
    for (const rel of walkFilesRelative(root, dirName)) {
      files.add(rel);
    }
  }

  // Bridge runtime files
  const bridgeDir = path.join(root, 'bridge');
  if (fs.existsSync(bridgeDir)) {
    for (const entry of fs.readdirSync(bridgeDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (
        entry.name.endsWith('.mjs') ||
        entry.name === 'package.json' ||
        entry.name === 'package-lock.json'
      ) {
        files.add(`bridge/${entry.name}`);
      }
    }

    for (const sub of ['driver', 'hooks']) {
      for (const rel of walkFilesRelative(root, path.join('bridge', sub), `bridge/${sub}`)) {
        files.add(rel);
      }
    }

    const consoleHtml = path.join(root, 'bridge', 'ui', 'dist', 'console.html');
    if (fs.existsSync(consoleHtml)) {
      files.add('bridge/ui/dist/console.html');
    }
  }

  for (const dir of ['packages/core', 'packages/agy-worker', 'packages/gemini-web-worker', 'packages/cli']) {
    const packageDir = path.join(root, dir);
    if (!fs.existsSync(packageDir)) continue;
    for (const entry of fs.readdirSync(packageDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.mjs') && !entry.name.endsWith('.test.mjs')) {
        files.add(`${dir}/${entry.name}`);
      }
    }
  }

  // The unified CLI reads Gateway state even when the Gateway server is installed separately.
  if (fs.existsSync(path.join(root, 'gemini-gateway', 'store.mjs'))) {
    files.add('gemini-gateway/store.mjs');
  }

  return [...files].sort();
}

export function computeLockHash(sourceDir = REPO_ROOT) {
  const root = path.resolve(sourceDir);
  const lockPath = path.join(root, 'bridge', 'package-lock.json');
  const fallbackPath = path.join(root, 'bridge', 'package.json');
  const filePath = fs.existsSync(lockPath) ? lockPath : fallbackPath;
  if (!fs.existsSync(filePath)) return null;
  const content = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(content).digest('hex');
}

/**
 * Computes a deterministic SHA-256 fingerprint across all staged runtime files
 * plus UI source files so update detection is exact even within the same millisecond.
 */
export function computeSourceFingerprint(sourceDir = REPO_ROOT) {
  const root = path.resolve(sourceDir);
  const runtimeFiles = collectRuntimeFiles(root);
  const uiSrcFiles = walkFilesRelative(root, path.join('bridge', 'ui', 'src'), 'bridge/ui/src');
  const allFiles = [...new Set([...runtimeFiles, ...uiSrcFiles])].sort();

  const hash = crypto.createHash('sha256');
  for (const rel of allFiles) {
    const abs = path.join(root, ...rel.split('/'));
    if (!fs.existsSync(abs)) continue;
    hash.update(rel);
    hash.update('\0');
    hash.update(fs.readFileSync(abs));
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function isUiBuildNeeded(sourceDir = REPO_ROOT) {
  const root = path.resolve(sourceDir);
  const distPath = path.join(root, 'bridge', 'ui', 'dist', 'console.html');
  if (!fs.existsSync(distPath)) {
    return { needed: true, reason: 'missing bridge/ui/dist/console.html' };
  }

  const distMtime = fs.statSync(distPath).mtimeMs;
  const srcFiles = walkFilesRelative(root, path.join('bridge', 'ui', 'src'), 'bridge/ui/src');
  const buildScript = path.join(root, 'bridge', 'ui', 'build.mjs');
  if (fs.existsSync(buildScript) && fs.statSync(buildScript).mtimeMs > distMtime) {
    return { needed: true, reason: 'bridge/ui/build.mjs is newer than dist' };
  }

  for (const rel of srcFiles) {
    const abs = path.join(root, ...rel.split('/'));
    if (fs.statSync(abs).mtimeMs > distMtime) {
      return { needed: true, reason: `${rel} is newer than dist` };
    }
  }
  return { needed: false, reason: 'up-to-date' };
}

function resolveNpmInvocation() {
  if (isWindows) {
    const nodeDir = path.dirname(process.execPath);
    const npmCli = path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (fs.existsSync(npmCli)) {
      return { command: process.execPath, baseArgs: [npmCli] };
    }
    const envNpm = process.env.npm_execpath;
    if (envNpm && fs.existsSync(envNpm)) {
      return { command: process.execPath, baseArgs: [envNpm] };
    }
    return { command: 'cmd.exe', baseArgs: ['/d', '/s', '/c', 'npm'] };
  }
  return { command: 'npm', baseArgs: [] };
}

function runCommandSync(command, args, { cwd, env = process.env, timeoutMs = 180000 } = {}) {
  const isWinBatch = isWindows && /\.(cmd|bat)$/i.test(command);
  const actualCmd = isWinBatch ? 'cmd.exe' : command;
  const actualArgs = isWinBatch ? ['/d', '/s', '/c', command, ...args] : args;
  const res = spawnSync(actualCmd, actualArgs, {
    cwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    exitCode: res.status ?? (res.error ? 1 : 0),
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    error: res.error || null,
  };
}

function runNpmSync(args, opts = {}) {
  const { command, baseArgs } = resolveNpmInvocation();
  return runCommandSync(command, [...baseArgs, ...args], opts);
}

export function ensureUiBuilt(sourceDir = REPO_ROOT, { skipBuild = false, forceBuild = false } = {}) {
  const root = path.resolve(sourceDir);
  const buildScript = path.join(root, 'bridge', 'ui', 'build.mjs');
  if (!fs.existsSync(buildScript)) {
    return { built: false, skipped: true, reason: 'no build script' };
  }
  if (skipBuild) {
    return { built: false, skipped: true, reason: 'skip-build flag' };
  }

  const check = isUiBuildNeeded(root);
  if (!forceBuild && !check.needed) {
    return { built: false, skipped: false, reason: 'up-to-date' };
  }

  // Ensure esbuild / dev dependencies are present in source bridge/ before building
  const sourceNodeModules = path.join(root, 'bridge', 'node_modules');
  if (!fs.existsSync(sourceNodeModules)) {
    const npmRes = runNpmSync(['install', '--no-audit', '--no-fund'], {
      cwd: path.join(root, 'bridge'),
    });
    if (npmRes.exitCode !== 0) {
      throw new Error(`Failed to install bridge devDependencies for UI build: ${npmRes.stderr || npmRes.stdout}`);
    }
  }

  const res = runCommandSync(process.execPath, [buildScript], { cwd: root });
  if (res.exitCode !== 0) {
    throw new Error(`UI build failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim()}`);
  }
  return { built: true, skipped: false, reason: forceBuild ? 'forced' : check.reason };
}

function installBridgeDeps(bridgeDir, { omitDev = true } = {}) {
  const hasLock = fs.existsSync(path.join(bridgeDir, 'package-lock.json'));
  const args = hasLock
    ? ['ci', ...(omitDev ? ['--omit=dev'] : []), '--no-audit', '--no-fund']
    : ['install', ...(omitDev ? ['--omit=dev'] : []), '--no-audit', '--no-fund'];

  const res = runNpmSync(args, { cwd: bridgeDir });
  if (res.exitCode !== 0) {
    throw new Error(
      `npm ${args[0]} failed in ${bridgeDir} (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim()}`,
    );
  }
  return { command: `npm ${args.join(' ')}`, exitCode: res.exitCode };
}

function resolveGlobalBinDir(explicitBinDir = null) {
  if (explicitBinDir) return path.resolve(explicitBinDir);
  if (isWindows) {
    const res = runNpmSync(['prefix', '-g']);
    const prefix = res.exitCode === 0 ? res.stdout.trim() : '';
    if (prefix && fs.existsSync(prefix)) {
      const nestedBin = path.join(prefix, 'bin');
      if (fs.existsSync(nestedBin)) return nestedBin;
      return prefix;
    }
    const appDataNpm = path.join(os.homedir(), 'AppData', 'Roaming', 'npm');
    if (fs.existsSync(appDataNpm)) return appDataNpm;
    return null;
  }
  const localBin = path.join(os.homedir(), '.local', 'bin');
  if (fs.existsSync(localBin)) return localBin;
  const res = runNpmSync(['prefix', '-g']);
  const prefix = res.exitCode === 0 ? res.stdout.trim() : '';
  return prefix ? path.join(prefix, 'bin') : null;
}

function syncGlobalCliShim(cliScriptPath, { enabled = true, binDir = null } = {}) {
  if (!enabled || !cliScriptPath || !fs.existsSync(cliScriptPath)) {
    return { installed: false, skipped: true, reason: !enabled ? 'custom-target' : 'cli-missing' };
  }
  const targetBin = resolveGlobalBinDir(binDir);
  if (!targetBin) {
    return { installed: false, skipped: true, reason: 'no-global-bin-dir' };
  }
  try {
    fs.mkdirSync(targetBin, { recursive: true });
    const absScript = path.resolve(cliScriptPath);
    const shellScript = (isWindows ? absScript.replaceAll('\\', '/') : absScript).replaceAll("'", "'\\''");
    const paths = [];
    for (const command of CLI_COMMANDS) {
      if (isWindows) {
        const cmdPath = path.join(targetBin, `${command}.cmd`);
        const cmdScript = absScript.replaceAll('%', '%%');
        fs.writeFileSync(cmdPath, `@echo off\r\nsetlocal DisableDelayedExpansion\r\nnode "${cmdScript}" %*\r\n`, 'utf8');
        paths.push(cmdPath);
      }
      const shPath = path.join(targetBin, command);
      fs.writeFileSync(shPath, `#!/bin/sh\nexec node '${shellScript}' "$@"\n`, 'utf8');
      if (!isWindows) fs.chmodSync(shPath, 0o755);
      paths.push(shPath);
    }
    return { installed: true, command: CLI_COMMANDS[0], commands: [...CLI_COMMANDS], binDir: targetBin, paths };
  } catch (err) {
    return { installed: false, error: err?.message || String(err) };
  }
}

function removeGlobalCliShim({ enabled = true, binDir = null } = {}) {
  if (!enabled) return { removed: false, skipped: true };
  const targetBin = resolveGlobalBinDir(binDir);
  if (!targetBin) return { removed: false, skipped: true };
  const removed = [];
  const names = isWindows ? CLI_COMMANDS.flatMap((name) => [`${name}.cmd`, name]) : CLI_COMMANDS;
  for (const name of names) {
    const full = path.join(targetBin, name);
    if (fs.existsSync(full)) {
      try {
        const content = fs.readFileSync(full, 'utf8').replaceAll('\\', '/');
        const unifiedShim = /^(?:exec )?node ['"][^\r\n]*\/packages\/cli\/index\.mjs['"] /m.test(content);
        const legacyShim = name.startsWith('codex-orch') && /^(?:exec )?node "[^\r\n]*\/bridge\/cli\.mjs" /m.test(content);
        if (unifiedShim || legacyShim) {
          fs.rmSync(full, { force: true });
          removed.push(full);
        }
      } catch {
        // Ignore cleanup failure
      }
    }
  }
  return { removed: removed.length > 0, paths: removed };
}

function readPluginManifest(dir) {
  return readJsonSafe(path.join(dir, 'plugin.json'), null);
}

// --- plugins.json (Dev-Link mode) helpers ---
function isMatchingDevLinkEntry(entry, sourceDir) {
  if (!entry || typeof entry !== 'object' || typeof entry.path !== 'string') return false;
  const parentDir = path.dirname(path.resolve(sourceDir));
  const repoDirName = path.basename(path.resolve(sourceDir));

  // Resolve ~/ if present
  const rawEntryPath = entry.path.startsWith('~/') || entry.path.startsWith('~\\')
    ? path.join(os.homedir(), entry.path.slice(2))
    : entry.path;

  if (normalizeForCompare(rawEntryPath) !== normalizeForCompare(parentDir)) {
    return false;
  }

  if (Array.isArray(entry.include_only)) {
    return entry.include_only.some((item) =>
      isWindows
        ? String(item).toLowerCase() === repoDirName.toLowerCase()
        : String(item) === repoDirName,
    );
  }
  return false;
}

function hasDevLinkEntry(pluginsJsonPath, sourceDir) {
  const cfg = readJsonSafe(pluginsJsonPath, null);
  if (!cfg || !Array.isArray(cfg.entries)) return false;
  return cfg.entries.some((entry) => isMatchingDevLinkEntry(entry, sourceDir));
}

function upsertDevLinkEntry(pluginsJsonPath, sourceDir) {
  const resolvedSource = path.resolve(sourceDir);
  const parentDir = toPosixDisplayPath(path.dirname(resolvedSource));
  const repoDirName = path.basename(resolvedSource);

  const existing = readJsonSafe(pluginsJsonPath, null);
  const cfg = existing && typeof existing === 'object' && !Array.isArray(existing)
    ? { ...existing }
    : {};

  const entries = Array.isArray(cfg.entries) ? [...cfg.entries] : [];
  const alreadyPresent = entries.some((entry) => isMatchingDevLinkEntry(entry, resolvedSource));

  if (!alreadyPresent) {
    entries.push({
      path: parentDir,
      include_only: [repoDirName],
    });
  }

  cfg.entries = entries;
  writeAtomicJson(pluginsJsonPath, cfg);
  return { added: !alreadyPresent, pluginsJsonPath, entry: { path: parentDir, include_only: [repoDirName] } };
}

function removeDevLinkEntry(pluginsJsonPath, sourceDir) {
  if (!fs.existsSync(pluginsJsonPath)) {
    return { removed: false, pluginsJsonPath };
  }

  const existing = readJsonSafe(pluginsJsonPath, null);
  if (!existing || typeof existing !== 'object' || !Array.isArray(existing.entries)) {
    return { removed: false, pluginsJsonPath };
  }

  const repoDirName = path.basename(path.resolve(sourceDir));
  let removed = false;
  const nextEntries = [];

  for (const entry of existing.entries) {
    if (!isMatchingDevLinkEntry(entry, sourceDir)) {
      nextEntries.push(entry);
      continue;
    }

    removed = true;
    const remainingInclude = entry.include_only.filter((item) =>
      isWindows
        ? String(item).toLowerCase() !== repoDirName.toLowerCase()
        : String(item) !== repoDirName,
    );
    if (remainingInclude.length > 0) {
      nextEntries.push({ ...entry, include_only: remainingInclude });
    }
  }

  if (!removed) {
    return { removed: false, pluginsJsonPath };
  }

  const nextCfg = { ...existing, entries: nextEntries };
  writeAtomicJson(pluginsJsonPath, nextCfg);
  return { removed: true, pluginsJsonPath };
}

// --- Live AGY CLI & Connect HTTP Integration ---
function resolveBinaryOnPath(names) {
  const pathEnv = process.env.PATH || process.env.Path || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      try {
        if (fs.statSync(full).isFile()) return full;
      } catch {
        // continue
      }
    }
  }
  return null;
}

export function validateWithAgy(pluginDir) {
  const agyBin = resolveBinaryOnPath(isWindows ? ['agy.exe', 'agy.cmd', 'agy'] : ['agy']);
  if (!agyBin) {
    return { available: false, ok: null, findings: [], skipped: true };
  }

  const res = runCommandSync(agyBin, ['plugin', 'validate', path.resolve(pluginDir), '--strict', '--json'], {
    cwd: path.resolve(pluginDir),
    timeoutMs: 15000,
  });

  let parsed = null;
  try {
    parsed = JSON.parse(res.stdout.trim());
  } catch {
    parsed = null;
  }

  const findings = Array.isArray(parsed?.findings) ? parsed.findings : [];
  const ok = res.exitCode === 0 && findings.length === 0;
  return {
    available: true,
    ok,
    exitCode: res.exitCode,
    findings,
    error: !ok && !parsed ? (res.stderr || res.stdout).trim() : null,
  };
}

export async function refreshAgyLive({ noRefresh = false, env = process.env } = {}) {
  if (noRefresh) {
    return { attempted: false, skipped: true, reason: 'no-refresh flag' };
  }

  const addr = env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !csrf) {
    return {
      attempted: false,
      skipped: true,
      reason: 'standalone',
      note: 'AGY discovers new plugins automatically; restart the MCP server in AGY MCP Settings if reloading an active server.',
    };
  }

  const baseUrl = `http://${addr}/exa.language_server_pb.LanguageServerService`;
  const headers = {
    'Content-Type': 'application/json',
    'x-codeium-csrf-token': csrf,
  };

  async function callRpc(method, body) {
    const resp = await fetch(`${baseUrl}/${method}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(4000),
    });
    if (!resp.ok) {
      throw new Error(`${method} HTTP ${resp.status}`);
    }
    return resp.json().catch(() => ({}));
  }

  const result = {
    attempted: true,
    refreshed: false,
    pluginDiscovered: false,
    mcpStatus: null,
    error: null,
  };

  try {
    await callRpc('RefreshMcpServers', { serverName: DEFAULT_MCP_SERVER_NAME });
    result.refreshed = true;

    const allPlugins = await callRpc('GetAllPlugins', {});
    if (Array.isArray(allPlugins?.plugins)) {
      const match = allPlugins.plugins.find((p) => p?.name === DEFAULT_PLUGIN_NAME);
      if (match) {
        result.pluginDiscovered = true;
        result.pluginDisabled = Boolean(match.disabled);
        result.pluginDir = typeof match.path === 'string' ? path.basename(match.path) : null;
      }
    }

    const mcpStates = await callRpc('GetMcpServerStates', {});
    const statesList = Array.isArray(mcpStates?.states)
      ? mcpStates.states
      : Array.isArray(mcpStates?.serverStates)
        ? mcpStates.serverStates
        : [];
    const srv = statesList.find(
      (s) => s?.serverName === DEFAULT_MCP_SERVER_NAME || s?.name === DEFAULT_MCP_SERVER_NAME,
    );
    if (srv) {
      result.mcpStatus = srv.status || srv.state || null;
    }
  } catch (err) {
    result.error = err?.message || String(err);
  }

  return result;
}

// --- Core Lifecycle Operations ---

/**
 * Installs `codex-orchestrator` in either `copy` mode (default, clean runtime staging)
 * or `dev-link` mode (non-destructive entry in `plugins.json`).
 */
export async function installPlugin(options = {}) {
  const defaults = getDefaultPaths(options.sourceDir || REPO_ROOT);
  const sourceDir = defaults.sourceDir;
  const targetDir = path.resolve(options.targetDir || defaults.targetDir);
  const pluginsJsonPath = path.resolve(options.pluginsJsonPath || defaults.pluginsJsonPath);
  const mode = options.mode === 'dev-link' ? 'dev-link' : 'copy';
  const skipBuild = Boolean(options.skipBuild);
  const forceDeps = Boolean(options.forceDeps);
  const noRefresh = Boolean(options.noRefresh);

  const manifest = readPluginManifest(sourceDir);
  if (!manifest || !manifest.name) {
    throw new Error(`Invalid plugin source directory: missing plugin.json in ${sourceDir}`);
  }

  const uiBuild = ensureUiBuilt(sourceDir, { skipBuild });

  if (mode === 'dev-link') {
    const bridgeDir = path.join(sourceDir, 'bridge');
    let depsInstalled = false;
    let depsSkipped = true;
    if (forceDeps || !fs.existsSync(path.join(bridgeDir, 'node_modules'))) {
      installBridgeDeps(bridgeDir, { omitDev: false });
      depsInstalled = true;
      depsSkipped = false;
    }

    // Remove conflicting copy mount if present so there is no duplicate plugin collision
    let removedConflictingCopy = false;
    const targetStat = safeLstat(targetDir);
    if (targetStat && normalizeForCompare(targetDir) !== normalizeForCompare(sourceDir)) {
      removePathSafe(targetDir);
      removedConflictingCopy = true;
    }

    const linkResult = upsertDevLinkEntry(pluginsJsonPath, sourceDir);
    const shouldSyncShim = Boolean(options.binDir || (!options.targetDir && !options.pluginsJsonPath));
    const cliShim = syncGlobalCliShim(path.join(sourceDir, 'packages', 'cli', 'index.mjs'), {
      enabled: shouldSyncShim,
      binDir: options.binDir || null,
    });
    const agyValidation = options.skipValidate ? { skipped: true } : validateWithAgy(sourceDir);
    const agyLive = await refreshAgyLive({ noRefresh });

    return {
      ok: true,
      action: 'install',
      mode: 'dev-link',
      name: manifest.name,
      version: manifest.version || '0.0.0',
      sourceDir,
      pluginsJsonPath,
      entry: linkResult.entry,
      removedConflictingCopy,
      uiBuild,
      depsInstalled,
      depsSkipped,
      cliShim,
      agyValidation,
      agyLive,
    };
  }

  // --- Copy Mode (clean runtime staging) ---
  // Replace legacy Windows junction / symlink if present (AGY scanner ignores Windows junctions)
  let replacedLegacyLink = false;
  const existingTargetStat = safeLstat(targetDir);
  if (existingTargetStat && existingTargetStat.isSymbolicLink()) {
    removePathSafe(targetDir);
    replacedLegacyLink = true;
  }

  fs.mkdirSync(targetDir, { recursive: true });

  const prevMeta = readJsonSafe(path.join(targetDir, META_FILENAME), null);
  const runtimeFiles = collectRuntimeFiles(sourceDir);
  const expectedSet = new Set(runtimeFiles);

  let copiedCount = 0;
  let unchangedCount = 0;

  for (const rel of runtimeFiles) {
    const srcAbs = path.join(sourceDir, ...rel.split('/'));
    const dstAbs = path.join(targetDir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(dstAbs), { recursive: true });

    const srcBuf = fs.readFileSync(srcAbs);
    let same = false;
    if (fs.existsSync(dstAbs)) {
      try {
        const dstBuf = fs.readFileSync(dstAbs);
        same = srcBuf.equals(dstBuf);
      } catch {
        same = false;
      }
    }

    if (same) {
      unchangedCount += 1;
    } else {
      fs.writeFileSync(dstAbs, srcBuf);
      copiedCount += 1;
    }
  }

  // Prune stale runtime files from previous installs (preserving bridge/node_modules & .install-meta.json)
  const prunedFiles = [];
  function pruneDir(absDir, relPrefix = '') {
    const entries = fs.readdirSync(absDir, { withFileTypes: true });
    for (const entry of entries) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const full = path.join(absDir, entry.name);

      if (rel === META_FILENAME || rel === 'bridge/node_modules') {
        continue;
      }

      if (entry.isSymbolicLink()) {
        removePathSafe(full);
        prunedFiles.push(rel);
      } else if (entry.isDirectory()) {
        pruneDir(full, rel);
        try {
          if (fs.readdirSync(full).length === 0) {
            fs.rmdirSync(full);
          }
        } catch {
          // Ignore non-empty dir
        }
      } else if (!expectedSet.has(rel)) {
        fs.rmSync(full, { force: true });
        prunedFiles.push(rel);
      }
    }
  }
  pruneDir(targetDir);

  // Smart dependency caching using SHA-256 of bridge/package-lock.json
  const lockHash = computeLockHash(sourceDir);
  const targetBridgeDir = path.join(targetDir, 'bridge');
  const targetNodeModules = path.join(targetBridgeDir, 'node_modules');
  const canSkipDeps =
    !forceDeps &&
    fs.existsSync(targetNodeModules) &&
    Boolean(lockHash) &&
    prevMeta?.lockHash === lockHash;

  let depsInstalled = false;
  let depsSkipped = false;
  if (canSkipDeps) {
    depsSkipped = true;
  } else {
    installBridgeDeps(targetBridgeDir, { omitDev: true });
    depsInstalled = true;
  }

  // Remove any conflicting dev-link entry from plugins.json when installing in copy mode
  let removedConflictingDevLink = false;
  if (hasDevLinkEntry(pluginsJsonPath, sourceDir)) {
    const rmRes = removeDevLinkEntry(pluginsJsonPath, sourceDir);
    removedConflictingDevLink = rmRes.removed;
  }

  const sourceFingerprint = computeSourceFingerprint(sourceDir);
  const meta = {
    schemaVersion: 1,
    name: manifest.name,
    version: manifest.version || '0.0.0',
    mode: 'copy',
    sourceDir,
    installedAt: new Date().toISOString(),
    lockHash,
    sourceFingerprint,
  };
  writeAtomicJson(path.join(targetDir, META_FILENAME), meta);

  const shouldSyncShim = Boolean(options.binDir || (!options.targetDir && !options.pluginsJsonPath));
  const cliShim = syncGlobalCliShim(path.join(targetDir, 'packages', 'cli', 'index.mjs'), {
    enabled: shouldSyncShim,
    binDir: options.binDir || null,
  });

  const agyValidation = options.skipValidate ? { skipped: true } : validateWithAgy(targetDir);
  const agyLive = await refreshAgyLive({ noRefresh });

  return {
    ok: true,
    action: options._action || 'install',
    mode: 'copy',
    name: manifest.name,
    version: manifest.version || '0.0.0',
    sourceDir,
    targetDir,
    copiedCount,
    unchangedCount,
    totalRuntimeFiles: runtimeFiles.length,
    prunedFiles,
    replacedLegacyLink,
    removedConflictingDevLink,
    uiBuild,
    depsInstalled,
    depsSkipped,
    meta,
    cliShim,
    agyValidation,
    agyLive,
  };
}

/**
 * Incrementally updates an installed plugin in its active mode (copy or dev-link).
 */
export async function updatePlugin(options = {}) {
  const status = getPluginStatus(options);
  const mode = status.mode === 'dev-link' ? 'dev-link' : 'copy';

  return installPlugin({
    ...options,
    mode,
    _action: 'update',
  });
}

/**
 * Safely uninstalls the plugin (removes copy dir and/or dev-link entry).
 * Preserves plugin runtime data by default unless `purgeData: true`.
 */
export async function uninstallPlugin(options = {}) {
  const defaults = getDefaultPaths(options.sourceDir || REPO_ROOT);
  const sourceDir = defaults.sourceDir;
  const targetDir = path.resolve(options.targetDir || defaults.targetDir);
  const pluginsJsonPath = path.resolve(options.pluginsJsonPath || defaults.pluginsJsonPath);
  const dataDirs = Array.isArray(options.dataDirs) && options.dataDirs.length > 0
    ? options.dataDirs.map((d) => path.resolve(d))
    : defaults.dataDirs;
  const purgeData = Boolean(options.purgeData);
  const noRefresh = Boolean(options.noRefresh);

  let removedCopyDir = false;
  if (safeLstat(targetDir) && normalizeForCompare(targetDir) !== normalizeForCompare(sourceDir)) {
    removedCopyDir = removePathSafe(targetDir);
  }

  const devLinkRemoval = removeDevLinkEntry(pluginsJsonPath, sourceDir);
  const shouldCleanShim = Boolean(options.binDir || (!options.targetDir && !options.pluginsJsonPath));
  const cliShim = removeGlobalCliShim({ enabled: shouldCleanShim, binDir: options.binDir || null });

  const purgedDataDirs = [];
  const preservedDataDirs = [];
  for (const dir of dataDirs) {
    if (!fs.existsSync(dir)) continue;
    if (purgeData) {
      removePathSafe(dir);
      purgedDataDirs.push(dir);
    } else {
      preservedDataDirs.push(dir);
    }
  }

  const agyLive = await refreshAgyLive({ noRefresh });

  return {
    ok: true,
    action: 'uninstall',
    name: DEFAULT_PLUGIN_NAME,
    targetDir,
    pluginsJsonPath,
    removedCopyDir,
    removedDevLink: devLinkRemoval.removed,
    purgeData,
    purgedDataDirs,
    preservedDataDirs,
    cliShim,
    agyLive,
  };
}

/**
 * Inspects current mount status, version, mode, and whether updates are available.
 */
export function getPluginStatus(options = {}) {
  const defaults = getDefaultPaths(options.sourceDir || REPO_ROOT);
  const sourceDir = defaults.sourceDir;
  const targetDir = path.resolve(options.targetDir || defaults.targetDir);
  const pluginsJsonPath = path.resolve(options.pluginsJsonPath || defaults.pluginsJsonPath);
  const dataDirs = Array.isArray(options.dataDirs) && options.dataDirs.length > 0
    ? options.dataDirs.map((d) => path.resolve(d))
    : defaults.dataDirs;

  const sourceManifest = readPluginManifest(sourceDir);
  const sourceVersion = sourceManifest?.version || '0.0.0';
  const currentLockHash = computeLockHash(sourceDir);
  const currentFingerprint = computeSourceFingerprint(sourceDir);
  const uiCheck = isUiBuildNeeded(sourceDir);

  const targetStat = safeLstat(targetDir);
  const isLegacyJunction = Boolean(targetStat && targetStat.isSymbolicLink());
  const hasCopyDir = Boolean(targetStat && targetStat.isDirectory());
  const hasDevLink = hasDevLinkEntry(pluginsJsonPath, sourceDir);

  let mode = 'not-installed';
  if (isLegacyJunction) {
    mode = 'junction-legacy';
  } else if (hasCopyDir && hasDevLink) {
    mode = 'both';
  } else if (hasCopyDir) {
    mode = 'copy';
  } else if (hasDevLink) {
    mode = 'dev-link';
  }

  const installed = mode !== 'not-installed';
  const meta = hasCopyDir ? readJsonSafe(path.join(targetDir, META_FILENAME), null) : null;
  const targetManifest = hasCopyDir ? readPluginManifest(targetDir) : null;
  const installedVersion = hasCopyDir
    ? (targetManifest?.version || meta?.version || null)
    : hasDevLink
      ? sourceVersion
      : null;

  let updateAvailable = false;
  if (mode === 'copy' || mode === 'both') {
    if (!meta || meta.sourceFingerprint !== currentFingerprint || installedVersion !== sourceVersion) {
      updateAvailable = true;
    } else if (uiCheck.needed) {
      updateAvailable = true;
    }
  } else if (mode === 'junction-legacy') {
    updateAvailable = true;
  } else if (mode === 'dev-link') {
    updateAvailable = uiCheck.needed || !fs.existsSync(path.join(sourceDir, 'bridge', 'node_modules'));
  }

  const depsUpToDate = mode === 'dev-link'
    ? fs.existsSync(path.join(sourceDir, 'bridge', 'node_modules'))
    : Boolean(
      hasCopyDir &&
      fs.existsSync(path.join(targetDir, 'bridge', 'node_modules')) &&
      meta?.lockHash === currentLockHash,
    );

  return {
    name: sourceManifest?.name || DEFAULT_PLUGIN_NAME,
    installed,
    mode,
    duplicateMount: mode === 'both',
    version: installedVersion,
    sourceVersion,
    installedAt: meta?.installedAt || null,
    updateAvailable,
    depsUpToDate,
    uiBuilt: !uiCheck.needed,
    uiBuildReason: uiCheck.reason,
    sourceDir,
    targetDir,
    pluginsJsonPath,
    meta,
    dataDirs: dataDirs.map((dir) => ({ path: dir, exists: fs.existsSync(dir) })),
  };
}

/**
 * Runs environment, dependency, Codex CLI, and strict AGY plugin validation checks.
 */
export async function runDoctor(options = {}) {
  const status = getPluginStatus(options);
  const checks = [];

  // 1. Node version >= 20
  const nodeMajor = Number.parseInt(process.versions.node.split('.')[0], 10);
  checks.push({
    id: 'node',
    label: 'Node.js runtime (>= 20)',
    status: nodeMajor >= 20 ? 'pass' : 'fail',
    detail: `v${process.versions.node}`,
  });

  // 2. npm availability
  const npmVer = runNpmSync(['--version'], { timeoutMs: 10000 });
  checks.push({
    id: 'npm',
    label: 'npm CLI',
    status: npmVer.exitCode === 0 ? 'pass' : 'fail',
    detail: npmVer.exitCode === 0 ? `v${npmVer.stdout.trim()}` : 'not found on PATH',
  });

  // 3. git availability
  const gitVer = runCommandSync('git', ['--version'], { timeoutMs: 10000 });
  checks.push({
    id: 'git',
    label: 'git CLI (worktree & 3-way merge)',
    status: gitVer.exitCode === 0 ? 'pass' : 'warn',
    detail: gitVer.exitCode === 0 ? gitVer.stdout.trim() : 'not found on PATH',
  });

  // 4. Official codex CLI
  const codexBin = resolveBinaryOnPath(
    isWindows ? ['codex.exe', 'codex.cmd', 'codex.bat', 'codex'] : ['codex'],
  );
  if (codexBin) {
    const codexVer = runCommandSync(codexBin, ['--version'], { timeoutMs: 10000 });
    const codexAuth = runCommandSync(codexBin, ['login', 'status'], { timeoutMs: 10000 });
    const authDetail = (codexAuth.stdout || codexAuth.stderr).trim().split(/\r?\n/)[0] || 'unknown';
    checks.push({
      id: 'codex-cli',
      label: 'Official @openai/codex CLI',
      status: codexVer.exitCode === 0 ? 'pass' : 'warn',
      detail: `${codexVer.stdout.trim() || codexBin} (${authDetail})`,
    });
  } else {
    checks.push({
      id: 'codex-cli',
      label: 'Official @openai/codex CLI',
      status: 'warn',
      detail: 'not found on PATH (install with: npm i -g @openai/codex)',
    });
  }

  // 5. Plugin mount status
  if (status.mode === 'junction-legacy') {
    checks.push({
      id: 'mount',
      label: 'Plugin installation mount',
      status: 'warn',
      detail: `Legacy symlink/junction at ${status.targetDir} (AGY ignores Windows junctions — run update/install to switch to copy mode)`,
    });
  } else if (status.duplicateMount) {
    checks.push({
      id: 'mount',
      label: 'Plugin installation mount',
      status: 'warn',
      detail: 'Both copy directory and dev-link entry exist (run install with preferred mode to clean duplicate)',
    });
  } else if (status.installed) {
    checks.push({
      id: 'mount',
      label: 'Plugin installation mount',
      status: 'pass',
      detail: `${status.mode} (v${status.version || status.sourceVersion})${status.updateAvailable ? ' — update available' : ''}`,
    });
  } else {
    checks.push({
      id: 'mount',
      label: 'Plugin installation mount',
      status: 'warn',
      detail: 'Not installed yet (run: npm run plugin:install)',
    });
  }

  // 6. Runtime bundle check
  const activeRoot = status.mode === 'copy' || status.mode === 'both'
    ? status.targetDir
    : status.sourceDir;
  const requiredFiles = [
    'plugin.json',
    'mcp_config.json',
    'hooks.json',
    'skills/agy-orch/SKILL.md',
    'packages/gemini-web-worker/server.mjs',
    'bridge/server.mjs',
    'bridge/ui/dist/console.html',
  ];
  const missing = requiredFiles.filter((rel) => !fs.existsSync(path.join(activeRoot, ...rel.split('/'))));
  const hasNodeModules = fs.existsSync(path.join(activeRoot, 'bridge', 'node_modules'));
  checks.push({
    id: 'runtime-files',
    label: 'Runtime files & bridge dependencies',
    status: missing.length === 0 && hasNodeModules ? 'pass' : 'fail',
    detail:
      missing.length > 0
        ? `Missing: ${missing.join(', ')}`
        : !hasNodeModules
          ? `Missing bridge/node_modules in ${activeRoot}`
          : `All required runtime files present in ${activeRoot}`,
  });

  // 7. Zero always-on rules check
  const hasRulesAgents = fs.existsSync(path.join(activeRoot, 'rules', 'AGENTS.md'));
  checks.push({
    id: 'zero-rules',
    label: 'Zero always-on rules/AGENTS.md invariant',
    status: hasRulesAgents ? 'fail' : 'pass',
    detail: hasRulesAgents ? 'Unexpected rules/AGENTS.md found' : 'Verified absent (0 idle token overhead)',
  });

  // 8. AGY strict validation
  const agyValidation = validateWithAgy(activeRoot);
  if (agyValidation.available) {
    checks.push({
      id: 'agy-validate',
      label: 'agy plugin validate --strict',
      status: agyValidation.ok ? 'pass' : 'fail',
      detail: agyValidation.ok
        ? '0 findings'
        : `${agyValidation.findings.length} finding(s)${agyValidation.error ? `: ${agyValidation.error}` : ''}`,
    });
  } else {
    checks.push({
      id: 'agy-validate',
      label: 'agy plugin validate --strict',
      status: 'skip',
      detail: 'agy CLI not found on PATH',
    });
  }

  // 9. Live AGY server probe (read-only if env vars present)
  const agyLive = await refreshAgyLive({ noRefresh: true });
  const ok = checks.every((c) => c.status !== 'fail');

  return {
    ok,
    checks,
    status,
    agyValidation,
    agyLive,
  };
}

// --- CLI Argument Parser ---
export function parseArgs(argv) {
  const positionals = [];
  const flags = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--') && !token.startsWith('-')) {
      positionals.push(token);
      continue;
    }

    if (token === '-h' || token === '--help') {
      flags.help = true;
      continue;
    }
    if (token === '-y' || token === '--yes') {
      flags.yes = true;
      continue;
    }

    const eqIdx = token.indexOf('=');
    if (eqIdx > 0) {
      const key = token.slice(2, eqIdx);
      const val = token.slice(eqIdx + 1);
      flags[key] = val;
    } else if (token.startsWith('--')) {
      const key = token.slice(2);
      const valueFlags = new Set(['mode', 'target', 'plugins-json', 'source', 'data-dir']);
      if (valueFlags.has(key) && i + 1 < argv.length && !argv[i + 1].startsWith('-')) {
        flags[key] = argv[i + 1];
        i += 1;
      } else {
        flags[key] = true;
      }
    }
  }

  return {
    command: positionals[0] || null,
    positionals,
    flags,
  };
}

function buildOptionsFromFlags(flags) {
  return {
    sourceDir: flags.source || REPO_ROOT,
    mode: typeof flags.mode === 'string' ? flags.mode : undefined,
    targetDir: typeof flags.target === 'string' ? flags.target : undefined,
    pluginsJsonPath: typeof flags['plugins-json'] === 'string' ? flags['plugins-json'] : undefined,
    dataDirs: typeof flags['data-dir'] === 'string' ? [flags['data-dir']] : undefined,
    skipBuild: Boolean(flags['skip-build']),
    forceDeps: Boolean(flags['force-deps']),
    noRefresh: Boolean(flags['no-refresh']),
    purgeData: Boolean(flags['purge-data']),
    yes: Boolean(flags.yes),
    json: Boolean(flags.json),
  };
}

// --- Human-Readable Printers ---
function printHelp() {
  const c = getPalette();
  process.stdout.write(
    [
      `${c.bold('codex-orchestrator')} plugin lifecycle manager`,
      '',
      'Usage:',
      '  node scripts/manage.mjs                  Open interactive menu (TTY)',
      '  node scripts/manage.mjs install [flags]  Install plugin (default: copy mode)',
      '  node scripts/manage.mjs update [flags]   Fast incremental update',
      '  node scripts/manage.mjs uninstall [flags] Remove plugin (preserves data by default)',
      '  node scripts/manage.mjs status [flags]   Show installation & update status',
      '  node scripts/manage.mjs doctor [flags]   Validate runtime, CLI, and AGY compliance',
      '  node scripts/manage.mjs config [flags]   Configure global model, effort & quota policy (0 token)',
      '  node scripts/manage.mjs watch [flags]    Live 1s ANSI terminal monitor for active Codex workers',
      '',
      'Flags:',
      '  --mode=copy|dev-link     Install mode (copy = clean staging, dev-link = plugins.json)',
      '  --target=<dir>           Custom install directory (default: ~/.gemini/config/plugins/codex-orchestrator)',
      '  --plugins-json=<path>    Custom plugins.json path (default: ~/.gemini/config/plugins.json)',
      '  --data-dir=<dir>         Override plugin data directory (for uninstall/status)',
      '  --force-deps             Force reinstalling bridge dependencies',
      '  --skip-build             Skip automatic UI build check',
      '  --no-refresh             Skip live AGY MCP server refresh',
      '  --purge-data             Also delete plugin runtime data on uninstall',
      '  --yes, -y                Skip interactive confirmation prompts',
      '  --json                   Output machine-readable JSON only',
      '  --help, -h               Show this help message',
      '',
    ].join('\n'),
  );
}

function printStatusHuman(st) {
  const c = getPalette();
  const stateLabel = !st.installed
    ? c.yellow('Not installed')
    : st.mode === 'junction-legacy'
      ? c.yellow('Legacy junction (update recommended)')
      : st.duplicateMount
        ? c.yellow('Duplicate mount (copy + dev-link)')
        : c.green(`Installed (${st.mode})`);

  const lines = [
    `${c.bold(st.name)}  ${stateLabel}`,
    `  Version:     ${st.version || '-'} ${c.dim(`(source: v${st.sourceVersion})`)}`,
    `  Mount:       ${st.mode === 'dev-link' ? st.pluginsJsonPath : st.targetDir}`,
    `  Source repo: ${st.sourceDir}`,
    `  UI bundle:   ${st.uiBuilt ? c.green('up-to-date') : c.yellow(`rebuild needed (${st.uiBuildReason})`)}`,
    `  Deps cache:  ${st.depsUpToDate ? c.green('up-to-date') : c.yellow('install needed')}`,
    `  Updates:     ${st.updateAvailable ? c.yellow('Update available') : c.green('Up to date')}`,
  ];
  if (st.installedAt) {
    lines.push(`  Installed:   ${st.installedAt}`);
  }
  const existingData = st.dataDirs.filter((d) => d.exists);
  if (existingData.length > 0) {
    lines.push(`  Data dirs:   ${existingData.map((d) => d.path).join(', ')}`);
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

function printInstallHuman(res) {
  const c = getPalette();
  const verb = res.action === 'update' ? 'Updated' : 'Installed';
  process.stdout.write(`${c.green('[OK]')} ${verb} ${c.bold(res.name)} v${res.version} (${res.mode} mode)\n`);
  if (res.mode === 'copy') {
    process.stdout.write(`  Target:      ${res.targetDir}\n`);
    process.stdout.write(
      `  Files:       ${res.copiedCount} synced, ${res.unchangedCount} unchanged (${res.totalRuntimeFiles} runtime files)\n`,
    );
    if (res.prunedFiles.length > 0) {
      process.stdout.write(`  Pruned:      ${res.prunedFiles.length} stale file(s)\n`);
    }
    if (res.replacedLegacyLink) {
      process.stdout.write(`  Migrated:    replaced legacy symlink/junction with real directory\n`);
    }
    if (res.removedConflictingDevLink) {
      process.stdout.write(`  Cleaned:     removed duplicate dev-link entry from plugins.json\n`);
    }
  } else {
    process.stdout.write(`  plugins.json: ${res.pluginsJsonPath}\n`);
    process.stdout.write(`  Entry:       ${res.entry.path} (include_only: ${res.entry.include_only.join(', ')})\n`);
    if (res.removedConflictingCopy) {
      process.stdout.write(`  Cleaned:     removed previous copy mount to avoid duplicate plugin\n`);
    }
  }

  process.stdout.write(
    `  UI bundle:   ${res.uiBuild.built ? 'rebuilt' : res.uiBuild.reason}\n`,
  );
  process.stdout.write(
    `  Bridge deps: ${res.depsSkipped ? 'cached (skipped npm ci)' : 'installed'}\n`,
  );

  if (res.agyValidation?.available) {
    const badge = res.agyValidation.ok ? c.green('0 findings') : c.yellow(`${res.agyValidation.findings.length} finding(s)`);
    process.stdout.write(`  AGY strict:  ${badge}\n`);
  }

  if (res.agyLive?.attempted) {
    if (res.agyLive.error) {
      process.stdout.write(`  AGY refresh: ${c.yellow(res.agyLive.error)}\n`);
    } else {
      const mcpLabel = res.agyLive.mcpStatus || 'refreshed';
      process.stdout.write(
        `  AGY live:    discovered=${res.agyLive.pluginDiscovered ? 'yes' : 'pending'}, mcp=${mcpLabel}\n`,
      );
    }
  } else if (res.agyLive?.note) {
    process.stdout.write(`  Note:        ${c.dim(res.agyLive.note)}\n`);
  }
}

function printUninstallHuman(res) {
  const c = getPalette();
  process.stdout.write(`${c.green('[OK]')} Uninstalled ${c.bold(res.name)}\n`);
  process.stdout.write(`  Copy dir:    ${res.removedCopyDir ? `removed (${res.targetDir})` : 'not present'}\n`);
  process.stdout.write(`  Dev-link:    ${res.removedDevLink ? `removed from ${res.pluginsJsonPath}` : 'not present'}\n`);
  if (res.purgedDataDirs.length > 0) {
    process.stdout.write(`  Data purged: ${res.purgedDataDirs.join(', ')}\n`);
  } else if (res.preservedDataDirs.length > 0) {
    process.stdout.write(`  Data kept:   ${res.preservedDataDirs.join(', ')}\n`);
  } else {
    process.stdout.write(`  Plugin data: none found\n`);
  }
  if (res.agyLive?.note) {
    process.stdout.write(`  Note:        ${c.dim(res.agyLive.note)}\n`);
  }
}

function printDoctorHuman(doc) {
  const c = getPalette();
  process.stdout.write(`${c.bold('codex-orchestrator doctor')}\n`);
  for (const check of doc.checks) {
    const tag =
      check.status === 'pass'
        ? c.green('[PASS]')
        : check.status === 'warn'
          ? c.yellow('[WARN]')
          : check.status === 'skip'
            ? c.dim('[SKIP]')
            : c.red('[FAIL]');
    process.stdout.write(`  ${tag} ${check.label}: ${check.detail}\n`);
  }
  if (doc.agyValidation?.findings?.length > 0) {
    process.stdout.write('\n  AGY validation findings:\n');
    for (const f of doc.agyValidation.findings) {
      process.stdout.write(`    - [${f.severity || 'info'}] ${f.message || JSON.stringify(f)}\n`);
    }
  }
}

// --- Interactive TUI Menu ---
async function runInteractiveMenu(baseOpts) {
  const c = getPalette();
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    while (true) {
      const st = getPluginStatus(baseOpts);
      const statusBadge = !st.installed
        ? c.yellow('not installed')
        : st.updateAvailable
          ? c.yellow(`${st.mode} · update available`)
          : c.green(`${st.mode} · up to date`);

      process.stdout.write(
        [
          '',
          `${c.bold('codex-orchestrator')} ${c.dim(`v${st.sourceVersion}`)}  [${statusBadge}]`,
          `${c.dim('--------------------------------------------------')}`,
          '  1) Install (Copy mode - recommended)',
          '  2) Install (Dev-Link mode via plugins.json)',
          '  3) Update installed plugin',
          '  4) Status',
          '  5) Doctor (validate environment & strict manifest)',
          '  6) Uninstall',
          '  7) Configure global model & quota policy (0 token)',
          '  8) Live terminal monitor (watch)',
          '  0) Exit',
          '',
        ].join('\n'),
      );

      let choice;
      try {
        choice = (await rl.question('Select an option [0-8]: ')).trim();
      } catch {
        break;
      }

      process.stdout.write('\n');
      try {
        if (choice === '0' || choice.toLowerCase() === 'q' || choice.toLowerCase() === 'exit') {
          break;
        } else if (choice === '1') {
          const res = await installPlugin({ ...baseOpts, mode: 'copy' });
          printInstallHuman(res);
        } else if (choice === '2') {
          const res = await installPlugin({ ...baseOpts, mode: 'dev-link' });
          printInstallHuman(res);
        } else if (choice === '3') {
          const res = await updatePlugin(baseOpts);
          printInstallHuman(res);
        } else if (choice === '4') {
          printStatusHuman(getPluginStatus(baseOpts));
        } else if (choice === '5') {
          const doc = await runDoctor(baseOpts);
          printDoctorHuman(doc);
        } else if (choice === '6') {
          const confirm = (await rl.question('Uninstall codex-orchestrator? [y/N]: ')).trim().toLowerCase();
          if (confirm !== 'y' && confirm !== 'yes') {
            process.stdout.write('Cancelled.\n');
            continue;
          }
          const purgeAns = (
            await rl.question('Also delete plugin data (config, metrics, logs)? [y/N]: ')
          ).trim().toLowerCase();
          const purgeData = purgeAns === 'y' || purgeAns === 'yes';
          const res = await uninstallPlugin({ ...baseOpts, purgeData });
          printUninstallHuman(res);
        } else if (choice === '7') {
          rl.close();
          const { main: cliMain } = await import('../bridge/cli.mjs');
          await cliMain(['config']);
          return;
        } else if (choice === '8') {
          rl.close();
          const { main: cliMain } = await import('../bridge/cli.mjs');
          await cliMain(['watch']);
          return;
        } else {
          process.stdout.write(`${c.yellow('Invalid selection.')} Enter a number from 0 to 8.\n`);
        }
      } catch (err) {
        process.stderr.write(`${c.red('[ERROR]')} ${err?.message || String(err)}\n`);
      }
    }
  } finally {
    rl.close();
  }
}

// --- Main CLI entrypoint ---
export async function main(argv = process.argv.slice(2)) {
  if (argv[0] === 'config' || argv[0] === 'watch') {
    const { main: cliMain } = await import('../bridge/cli.mjs');
    return cliMain(argv);
  }
  const { command, flags } = parseArgs(argv);
  const opts = buildOptionsFromFlags(flags);

  if (flags.help || command === 'help') {
    printHelp();
    return 0;
  }

  if (!command) {
    if (process.stdin.isTTY && process.stdout.isTTY && !opts.json) {
      await runInteractiveMenu(opts);
      return 0;
    }
    printHelp();
    return 0;
  }

  if (command === 'install') {
    const res = await installPlugin(opts);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      printInstallHuman(res);
    }
    return 0;
  }

  if (command === 'update') {
    const res = await updatePlugin(opts);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      printInstallHuman(res);
    }
    return 0;
  }

  if (command === 'uninstall') {
    const res = await uninstallPlugin(opts);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      printUninstallHuman(res);
    }
    return 0;
  }

  if (command === 'status') {
    const st = getPluginStatus(opts);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(st, null, 2)}\n`);
    } else {
      printStatusHuman(st);
    }
    return 0;
  }

  if (command === 'doctor') {
    const doc = await runDoctor(opts);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(doc, null, 2)}\n`);
    } else {
      printDoctorHuman(doc);
    }
    return doc.ok ? 0 : 1;
  }

  process.stderr.write(`Unknown command: ${command}\nRun "node scripts/manage.mjs --help" for usage.\n`);
  return 2;
}

const isMain = process.argv[1] && normalizeForCompare(process.argv[1]) === normalizeForCompare(__filename);
if (isMain) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`Error: ${err?.message || String(err)}\n`);
      process.exitCode = 1;
    });
}
