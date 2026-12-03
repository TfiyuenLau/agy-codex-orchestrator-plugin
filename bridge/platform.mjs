import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const isWindows = process.platform === 'win32';

/**
 * Inspects a Windows npm-generated .cmd shim to extract the underlying JS entry
 * script so we can spawn Node directly without invoking cmd.exe.
 */
function parseNpmCmdShim(cmdPath) {
  try {
    const content = fs.readFileSync(cmdPath, 'utf8');
    const dir = path.dirname(cmdPath);
    // Standard npm shim pattern: "%dp0%\node_modules\...\bin\codex.js"
    const match = content.match(/"%(?:dp0|~dp0)%\\([^"]+\.(?:m?js|cjs))"/i);
    if (match) {
      const candidate = path.resolve(dir, match[1]);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  } catch {
    // Fall through to cmd execution if shim cannot be read
  }
  return null;
}

/**
 * Resolves the official `codex` CLI binary across Windows, WSL, Linux, and macOS
 * without shell injection.
 *
 * @param {NodeJS.ProcessEnv} [env=process.env]
 * @returns {{ command: string, baseArgs: string[], useShell: boolean }}
 */
export function resolveCodexCommand(env = process.env) {
  const explicit = env.CODEX_CLI_PATH || env.CODEX_BIN;
  if (explicit && explicit.trim()) {
    const trimmed = explicit.trim();
    if (isWindows && /\.(cmd|bat)$/i.test(trimmed)) {
      const jsTarget = parseNpmCmdShim(trimmed);
      if (jsTarget) {
        return { command: process.execPath, baseArgs: [jsTarget], useShell: false };
      }
      return { command: trimmed, baseArgs: [], useShell: true };
    }
    return { command: trimmed, baseArgs: [], useShell: false };
  }

  const pathEnv = env.PATH || env.Path || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const candidates = isWindows
    ? ['codex.exe', 'codex.cmd', 'codex.bat', 'codex']
    : ['codex'];

  for (const dir of dirs) {
    for (const name of candidates) {
      const fullPath = path.join(dir, name);
      try {
        const stat = fs.statSync(fullPath);
        if (!stat.isFile()) continue;

        if (isWindows && /\.(cmd|bat)$/i.test(name)) {
          const jsTarget = parseNpmCmdShim(fullPath);
          if (jsTarget) {
            return { command: process.execPath, baseArgs: [jsTarget], useShell: false };
          }
          return { command: fullPath, baseArgs: [], useShell: true };
        }

        if (!isWindows) {
          fs.accessSync(fullPath, fs.constants.X_OK);
        }
        return { command: fullPath, baseArgs: [], useShell: false };
      } catch {
        // Not found or not executable in this PATH segment
      }
    }
  }

  if (isWindows) {
    return { command: 'codex.cmd', baseArgs: [], useShell: true };
  }
  return { command: 'codex', baseArgs: [], useShell: false };
}

/**
 * Safely spawns a child process across platforms with `windowsHide: true`,
 * clean stdio pipes, and Windows .cmd/.bat handling.
 *
 * @param {string} command
 * @param {string[]} [args=[]]
 * @param {import('node:child_process').SpawnOptions & { useShell?: boolean }} [options={}]
 */
export function spawnSafe(command, args = [], options = {}) {
  const { useShell, ...rest } = options;
  const needsShell =
    rest.shell !== undefined
      ? rest.shell
      : useShell !== undefined
        ? Boolean(useShell)
        : isWindows && /\.(cmd|bat)$/i.test(command);

  const spawnOptions = {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    ...rest,
    shell: needsShell,
  };

  return spawn(command, args, spawnOptions);
}

/**
 * Creates a directory junction on Windows or a directory symlink on POSIX.
 * Safe no-op if `targetPath` does not exist or `linkPath` already exists.
 *
 * @param {string} targetPath
 * @param {string} linkPath
 * @returns {boolean} true if a new link was created, false if no-op
 */
export function linkDir(targetPath, linkPath) {
  if (!targetPath || !linkPath) return false;
  const resolvedTarget = path.resolve(targetPath);
  const resolvedLink = path.resolve(linkPath);

  if (!fs.existsSync(resolvedTarget)) {
    return false;
  }

  try {
    fs.lstatSync(resolvedLink);
    return false; // Already exists (file, dir, or symlink/junction)
  } catch {
    // Does not exist yet; proceed
  }

  fs.mkdirSync(path.dirname(resolvedLink), { recursive: true });
  fs.symlinkSync(resolvedTarget, resolvedLink, isWindows ? 'junction' : 'dir');
  return true;
}

/**
 * Encodes path segments for RFC 8089 file:// URIs while preserving `/` separators.
 */
function encodeUriSegments(segments) {
  return segments.map((seg) => encodeURIComponent(seg)).join('/');
}

/**
 * Converts an absolute OS path (Windows `D:\...`, UNC `\\host\share\...`, or
 * POSIX `/...`) into an RFC 8089 `file:///...` URI.
 *
 * @param {string} filePath
 * @returns {string}
 */
export function toFileUri(filePath) {
  if (!filePath || typeof filePath !== 'string') {
    throw new TypeError('toFileUri requires a non-empty file path string');
  }
  const trimmed = filePath.trim();
  if (/^file:\/\//i.test(trimmed)) {
    return trimmed;
  }

  // Windows UNC path: \\server\share\path
  if (/^\\\\[^\\]+\\[^\\]+/.test(trimmed)) {
    const withoutPrefix = trimmed.slice(2).replace(/\\/g, '/');
    const [host, ...rest] = withoutPrefix.split('/');
    return `file://${host}/${encodeUriSegments(rest)}`;
  }

  // Windows drive-letter path: D:\foo\bar or D:/foo/bar
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) {
    const normalized = trimmed.replace(/\\/g, '/');
    const drive = normalized.slice(0, 2); // e.g. "D:"
    const rest = normalized.slice(3).split('/').filter((s, idx, arr) => !(s === '' && idx === arr.length - 1));
    return `file:///${drive}/${encodeUriSegments(rest)}`;
  }

  // POSIX absolute path: /foo/bar (even when evaluated on Windows)
  if (trimmed.startsWith('/')) {
    const rest = trimmed.slice(1).split('/');
    return `file:///${encodeUriSegments(rest)}`;
  }

  // Relative path: resolve against process cwd first
  return toFileUri(path.resolve(trimmed));
}

function isWindowsDrivePath(p) {
  return /^[a-zA-Z]:[\\/]/.test(p) || /^[a-zA-Z]:$/.test(p);
}

function isPosixAbsolutePath(p) {
  return p.startsWith('/') && !p.startsWith('//');
}

/**
 * Normalizes a file path for deterministic boundary comparison.
 * Collapses `..` and `.` segments, standardizes separators to `/`, strips
 * trailing slashes (except roots), and lowercases Windows paths.
 *
 * @param {string} p
 * @returns {string}
 */
export function normalizePathForCompare(p) {
  if (!p || typeof p !== 'string') return '';
  const trimmed = p.trim();
  if (!trimmed) return '';

  // Handle POSIX paths cleanly even when running on Windows (e.g. cross-platform tests)
  if (isPosixAbsolutePath(trimmed) && !isWindowsDrivePath(trimmed)) {
    const resolvedPosix = path.posix.normalize(trimmed);
    return resolvedPosix.length > 1 ? resolvedPosix.replace(/\/+$/, '') : resolvedPosix;
  }

  // Handle Windows drive paths cleanly even when running on POSIX
  if (isWindowsDrivePath(trimmed)) {
    const drive = trimmed[0].toLowerCase();
    const restRaw = trimmed.slice(2).replace(/\\/g, '/');
    const normalizedRest = path.posix.normalize(restRaw.startsWith('/') ? restRaw : `/${restRaw}`);
    const cleanRest = normalizedRest.length > 1 ? normalizedRest.replace(/\/+$/, '') : normalizedRest;
    return `${drive}:${cleanRest.toLowerCase()}`;
  }

  const resolved = path.resolve(trimmed);
  let normalized = resolved.replace(/\\/g, '/');
  if (isWindows || isWindowsDrivePath(normalized)) {
    normalized = normalized.toLowerCase();
  }
  if (normalized.length > 1 && !/^[a-z]:\/$/i.test(normalized)) {
    normalized = normalized.replace(/\/+$/, '');
  }
  return normalized;
}

/**
 * Validates that `targetPath` lies strictly inside at least one of `workspacePaths`.
 * Blocks `..` traversal, sibling prefix spoofing, null bytes, and cross-drive escapes.
 *
 * @param {string} targetPath
 * @param {string | string[]} workspacePaths
 * @returns {boolean}
 */
export function isPathInsideWorkspace(targetPath, workspacePaths) {
  if (!targetPath || typeof targetPath !== 'string' || targetPath.includes('\0')) {
    return false;
  }
  const workspaces = Array.isArray(workspacePaths)
    ? workspacePaths
    : typeof workspacePaths === 'string'
      ? [workspacePaths]
      : [];

  if (workspaces.length === 0) return false;

  const trimmedTarget = targetPath.trim();
  if (!trimmedTarget) return false;

  const targetIsWinAbs = isWindowsDrivePath(trimmedTarget) || /^\\\\/.test(trimmedTarget);
  const targetIsPosixAbs = isPosixAbsolutePath(trimmedTarget);

  for (const ws of workspaces) {
    if (!ws || typeof ws !== 'string' || ws.includes('\0')) continue;
    const trimmedWs = ws.trim();
    if (!trimmedWs) continue;

    const wsIsWinAbs = isWindowsDrivePath(trimmedWs);
    const wsIsPosixAbs = isPosixAbsolutePath(trimmedWs);

    // Block cross-style escapes (e.g., Windows target against POSIX workspace or vice versa)
    if (wsIsPosixAbs && targetIsWinAbs) continue;
    if (wsIsWinAbs && targetIsPosixAbs) continue;

    let resolvedTarget;
    let resolvedWs;

    if (wsIsPosixAbs) {
      resolvedWs = normalizePathForCompare(trimmedWs);
      const joined = targetIsPosixAbs
        ? trimmedTarget
        : path.posix.join(trimmedWs, trimmedTarget.replace(/\\/g, '/'));
      resolvedTarget = normalizePathForCompare(joined);
    } else if (wsIsWinAbs) {
      resolvedWs = normalizePathForCompare(trimmedWs);
      if (targetIsWinAbs) {
        resolvedTarget = normalizePathForCompare(trimmedTarget);
      } else {
        const wsDrive = trimmedWs.slice(0, 2);
        const wsRest = trimmedWs.slice(2).replace(/\\/g, '/');
        const joinedRest = path.posix.resolve(wsRest || '/', trimmedTarget.replace(/\\/g, '/'));
        resolvedTarget = normalizePathForCompare(`${wsDrive}${joinedRest}`);
      }
    } else {
      resolvedWs = normalizePathForCompare(path.resolve(trimmedWs));
      resolvedTarget = normalizePathForCompare(path.resolve(trimmedWs, trimmedTarget));
    }

    if (!resolvedWs || !resolvedTarget) continue;

    // Cross-drive guard
    const wsDriveMatch = resolvedWs.match(/^([a-z]:)\//);
    const targetDriveMatch = resolvedTarget.match(/^([a-z]:)\//);
    if ((wsDriveMatch || targetDriveMatch) && wsDriveMatch?.[1] !== targetDriveMatch?.[1]) {
      continue;
    }

    if (resolvedTarget === resolvedWs) {
      return true;
    }

    const prefix = resolvedWs.endsWith('/') ? resolvedWs : `${resolvedWs}/`;
    if (resolvedTarget.startsWith(prefix)) {
      return true;
    }
  }

  return false;
}
