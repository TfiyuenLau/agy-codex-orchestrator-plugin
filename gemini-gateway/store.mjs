import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { Script } from 'node:vm';

const pem = /-----BEGIN [^-\r\n]+-----[\s\S]*?(?:-----END [^-\r\n]+-----|$)/gi;
export function sanitizeGatewayText(text, localPaths = []) {
  text = String(text).replace(/\x1b\[[0-9;]*m/g, '')
    .replace(pem, '[redacted]')
    .replace(/\bBearer\s+[^\s"',;]+/gi, '[redacted]')
    .replace(/\b(?:sk-|ghp_|AIza)[\w.+/-]+/g, '[redacted]')
    .replace(/(\b(?:\w+_)?(?:KEY|TOKEN|SECRET|PASSWORD)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, '$1[redacted]')
    .replace(/\b[a-z][\w+.-]*:\/\/[^\s)>]+/gi, '[link omitted]');
  for (const location of localPaths.filter(Boolean)) {
    text = text.replaceAll(location, '[path omitted]').replaceAll(normalizeFile(location), '[path omitted]');
  }
  return text.replace(/(?:[A-Z]:[\\/]|\\\\|(?<![\p{L}\p{N}_.@+/-])\/)[^\s)>]+/giu, '[path omitted]');
}

function boundedLimit(value, max) {
  if (!Number.isInteger(value) || value < 1) throw new Error('Limit must be a positive integer.');
  return Math.min(value, max);
}

// Bound backtracking time for user-supplied patterns. Only fixed code runs in the VM.
function scan(lines, pattern, hits, remaining) {
  let count = 0;
  for (let i = 0; i < lines.length; i++) {
    for (const match of lines[i].matchAll(pattern)) {
      if (count++ < remaining) hits.push([i, match.index]);
    }
  }
  return count;
}
const searchLines = new Script(`(${scan})(lines, pattern, hits, remaining)`);

export const projectIdPattern = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const taskIdPattern = /^T-[a-f0-9]{16}$/;
const safeRelativePath = /^(?!\/)(?!.*(?:^|\/)\.{1,2}(?:\/|$))[\p{L}\p{N}_. /@+-]+$/u;
const excludedPath = /(?:^|\/)(?:\.(?:git|gemini|codex|agents|aws|ssh|env|npmrc)(?:\/|\.|$)|agents\.md(?:\/|$)|(?:id_rsa|id_ed25519|credentials|secrets)[^/]*|[^/]*\.(?:pem|key|p12|pfx)(?:\/|$))/i;
const maxFileBytes = 32_768;
const maxTotalBytes = 64_000;
export const normalizeFile = (name) => name.replaceAll('\\', '/');
export const defaultVerifyCommands = Object.freeze([
  'npm test', 'npm run test', 'node --test', 'pytest', 'cargo test', 'go test',
  'npx tsc --noEmit', 'pnpm test', 'yarn test',
]);
export const projectScopeMode = (project) => project.mode ?? 'files';
export const isProjectPath = (name) => typeof name === 'string' && safeRelativePath.test(name)
  && !excludedPath.test(name) && path.posix.normalize(name) === name
  && name.split('/').every((part) => part && !/[. ]$/.test(part)
    && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));

function verifyTokens(command) {
  if (typeof command !== 'string' || !command.trim() || command.length > 240 || /[;&|><$`\r\n()]/.test(command)) {
    throw new Error('Use an allowed verification command without shell metacharacters.');
  }
  const tokens = command.trim().split(/[ \t]+/);
  if (!/^[a-z0-9][a-z0-9_.-]*$/i.test(tokens[0])
    || tokens.some((token) => !/^[\p{L}\p{N}_.@/+=:-]+$/u.test(token))) {
    throw new Error('Use an executable name and literal arguments for verification.');
  }
  return tokens;
}

export function validateVerifyCommand(project, command) {
  const tokens = verifyTokens(command);
  const allowed = project.allowedVerifyCommands ?? defaultVerifyCommands;
  const matches = allowed.some((prefix) => {
    const parts = verifyTokens(prefix);
    return parts.every((part, index) => tokens[index] === part)
      && tokens.slice(parts.length).every((part) => {
        if (part.startsWith('-')) return false;
        if (tokens[0] === 'go' && part === './...') return true;
        return isProjectPath(part.replace(/^\.\//, ''));
      });
  });
  if (!matches) throw new Error('Verification command is outside the project allowlist. Register any additional options locally.');
  return tokens;
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporaryFile = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporaryFile, JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporaryFile, file);
  } finally {
    fs.rmSync(temporaryFile, { force: true });
  }
}

function listFiles(directory) {
  try {
    return fs.readdirSync(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function validateId(id, pattern) {
  if (typeof id !== 'string' || !pattern.test(id)) throw new Error('Invalid identifier.');
  return id;
}

// Resolve the *opened handle*. A second path lookup alone cannot detect a
// parent directory exchanged for a junction during open.
const windowsHandlePath = `
$ErrorActionPreference = 'Stop'
Add-Type -Namespace Gateway -Name FilePath -MemberDefinition @"
[System.Runtime.InteropServices.DllImport("kernel32.dll")]
public static extern System.IntPtr GetStdHandle(int which);
[System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode)]
public static extern uint GetFinalPathNameByHandle(System.IntPtr h, System.Text.StringBuilder path, uint length, uint flags);
"@
$p = New-Object Text.StringBuilder 32768
$n = [Gateway.FilePath]::GetFinalPathNameByHandle([Gateway.FilePath]::GetStdHandle(-10), $p, 32768, 0)
if ($n -eq 0 -or $n -ge 32768) { exit 1 }
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
[Console]::Write($p.ToString())
`;
function verifyOpenedPath(fd, file) {
  let opened;
  const options = { stdio: [fd, 'pipe', 'pipe'], encoding: 'utf8', windowsHide: true, timeout: 10_000 };
  if (process.platform === 'win32') {
    const powershell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    opened = execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(windowsHandlePath, 'utf16le').toString('base64')], options);
    file = path.toNamespacedPath(file);
  } else if (process.platform === 'darwin') {
    // Darwin exposes F_GETPATH through fcntl(2).
    opened = execFileSync('/usr/bin/perl', ['-e', 'my $p = "\\0" x 1024; fcntl(STDIN, 50, $p) or die $!; print unpack("Z*", $p)'], options);
  } else {
    opened = fs.readlinkSync(`/proc/self/fd/${fd}`);
  }
  if (opened !== file) throw new Error('File location has changed.');
}

function readFile(root, name, byteLimit = maxFileBytes) {
  if (!isProjectPath(name)) {
    throw new Error('Use project-relative paths to source or documentation files.');
  }
  const file = path.join(root, name);
  const before = fs.lstatSync(file, { bigint: true });
  if (!before.isFile() || fs.realpathSync.native(file) !== file) throw new Error('File location has changed.');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) throw new Error('File location has changed.');
    if (opened.size > BigInt(byteLimit)) throw new Error(`${name}: ${opened.size} bytes exceeds the ${byteLimit}-byte file limit.`);
    verifyOpenedPath(fd, file);
    const data = Buffer.alloc(Number(opened.size) + 1);
    let bytes = 0;
    while (bytes < data.length) {
      const count = fs.readSync(fd, data, bytes, data.length - bytes, bytes);
      if (!count) break;
      bytes += count;
    }
    if (bytes !== Number(opened.size)) throw new Error('File size changed during the read.');
    const content = data.subarray(0, bytes);
    if (content.includes(0)) throw new Error('Expected a regular text file.');
    return { name, bytes, text: new TextDecoder('utf-8', { fatal: true }).decode(content) };
  } finally {
    fs.closeSync(fd);
  }
}

export function projectRoot(project) {
  if (!project) throw new Error('Unknown project.');
  const root = fs.realpathSync(project.root);
  if (root !== project.root) throw new Error('Repository location has changed.');
  return root;
}

function gitFiles(root, pathspec = []) {
  return execFileSync('git', ['ls-files', '--cached', '-z', '--', ...pathspec], {
    cwd: root, encoding: 'utf8', windowsHide: true, timeout: 10_000, maxBuffer: 32 * 1024 * 1024,
  }).split('\0').filter(Boolean);
}

export function checkTargetLocation(root, name) {
  if (!isProjectPath(name)) throw new Error('Select project-relative files in the registered scope.');
  const parts = name.split('/');
  let location = root;
  for (const [index, part] of parts.entries()) {
    location = path.join(location, part);
    const stat = fs.lstatSync(location, { throwIfNoEntry: false });
    if (!stat) return null;
    const isTarget = index === parts.length - 1;
    if (fs.realpathSync.native(location) !== location
      || (isTarget ? !stat.isFile() || stat.nlink > 1 : !stat.isDirectory())) {
      throw new Error('File location is outside the writable scope or is not a regular file.');
    }
    if (isTarget) return stat;
  }
}

export function validateWriteTargets(project, names) {
  const root = projectRoot(project);
  const entries = names.map((name) => [name, checkTargetLocation(root, name)]);
  const scope = new Set(project.files);
  const outside = projectScopeMode(project) === 'files' ? names.filter((name) => !scope.has(name)) : [];
  const tracked = outside.length ? new Set(gitFiles(root, outside.map((name) => `:(literal)${name}`))) : new Set();
  for (const [name, existing] of entries) {
    if (outside.includes(name) && (existing || tracked.has(name))) {
      throw new Error('Select registered files or new project-relative files.');
    }
  }
}

export function readProjectFiles(project, selectedFiles) {
  const root = projectRoot(project);
  const scope = new Set(projectScopeMode(project) === 'repo'
    ? gitFiles(root, selectedFiles.map((name) => `:(literal)${normalizeFile(name)}`)) : project.files);
  const files = selectedFiles.map(normalizeFile).map((name) => {
    if (!scope.has(name)) throw new Error('File is outside the registered scope.');
    return readFile(root, name);
  });
  const total = files.reduce((sum, file) => sum + file.bytes, 0);
  if (total > maxTotalBytes) {
    const breakdown = files.map(({ name, bytes }) => `${name}: ${bytes}`).join(', ');
    throw new Error(`Selected ${total} bytes exceeds the 64,000-byte limit. Bytes per file: ${breakdown}.`);
  }
  return files;
}

export function createStore(dataDir) {
  const projectsDir = path.join(dataDir, 'projects');
  const tasksDir = path.join(dataDir, 'tasks');
  const taskFile = (id) => path.join(tasksDir, `${validateId(id, taskIdPattern)}.json`);
  const projectFile = (id) => path.join(projectsDir, `${validateId(id, projectIdPattern)}.json`);
  const approvalFile = (id) => path.join(dataDir, 'approvals', `${validateId(id, taskIdPattern)}.json`);
  const accountFile = (id) => path.join(dataDir, 'accounts', `${validateId(id, projectIdPattern)}.json`);
  const allTasks = () => listFiles(tasksDir)
    .filter((name) => name.endsWith('.json') && taskIdPattern.test(name.slice(0, -5)))
    .map((name) => readJson(path.join(tasksDir, name))).filter(Boolean);
  return {
    dataDir,
    getProject: (id) => readJson(projectFile(id)),
    listProjects() {
      return listFiles(projectsDir)
        .filter((name) => name.endsWith('.json')).sort()
        .map((name) => readJson(path.join(projectsDir, name)));
    },
    registerProject(id, directory, patterns = [], operation = 'replace') {
      const location = fs.realpathSync(directory);
      const git = (args) => execFileSync('git', args, { cwd: location, encoding: 'utf8', windowsHide: true, timeout: 10_000 });
      const root = fs.realpathSync(git(['rev-parse', '--show-toplevel']).trim());
      if (location !== root) throw new Error('Select the root of a Git repository.');
      const existing = readJson(projectFile(id));
      if (existing && existing.root !== root) throw new Error('Use a new project ID for a different repository.');
      if (operation !== 'replace' && !existing) throw new Error('Unknown project.');
      if (operation !== 'replace' && projectScopeMode(existing) === 'repo') {
        throw new Error('Register an explicit file selection before using add or remove.');
      }
      const matched = new Set();
      for (const pattern of patterns.map(normalizeFile)) {
        if (!isProjectPath(pattern.replace(/[*?]/g, 'x'))) {
          throw new Error('Use project-relative paths to source or documentation files.');
        }
        const glob = /[*?]/.test(pattern);
        // Literal removal also works after a file has been deleted from Git.
        const names = operation === 'remove' && !glob ? [pattern]
          : gitFiles(root, [`:(${glob ? 'glob' : 'literal'})${pattern}`])
            .filter((name) => isProjectPath(name) && (glob || name === pattern));
        if (!names.length) throw new Error(`No Git-tracked files matched ${pattern}.`);
        for (const name of names) matched.add(name);
      }
      let files = [...matched];
      if (operation === 'add') files = [...new Set([...existing.files, ...matched])];
      if (operation === 'remove') files = existing.files.filter((name) => !matched.has(name));
      const project = {
        id, root, files, mode: operation === 'replace' && !patterns.length ? 'repo' : 'files',
        allowedVerifyCommands: existing?.allowedVerifyCommands ?? [...defaultVerifyCommands],
      };
      const preview = this.previewProject(project);
      writeJson(projectFile(id), project);
      return { ...preview, matchedFiles: [...matched] };
    },
    previewProject(project) {
      const root = projectRoot(project);
      const totalBytes = project.files.reduce((sum, name) => sum + (checkTargetLocation(root, name)?.size ?? 0), 0);
      return {
        ...project, mode: projectScopeMode(project),
        allowedVerifyCommands: project.allowedVerifyCommands ?? [...defaultVerifyCommands], totalBytes,
      };
    },
    getProjectTree(id, { prefix = '', limit = 200 } = {}) {
      const project = this.getProject(id);
      const root = projectRoot(project);
      prefix = normalizeFile(prefix);
      if (prefix && !isProjectPath(prefix.replace(/\/$/, ''))) throw new Error('Use a project-relative prefix.');
      if (!Number.isInteger(limit) || limit < 1) throw new Error('File limit must be a positive integer.');
      limit = Math.min(limit, 500);
      const scopeMode = projectScopeMode(project);
      const scope = new Set(project.files);
      const files = [];
      for (const name of new Set(gitFiles(root))) {
        if (!name.startsWith(prefix) || !isProjectPath(name) || (scopeMode === 'files' && !scope.has(name))) continue;
        let stat;
        try { stat = checkTargetLocation(root, name); } catch { continue; }
        if (!stat) continue;
        if (files.length === limit) return { projectId: id, scopeMode, files, truncated: true };
        files.push({ path: name, bytes: stat.size });
      }
      return { projectId: id, scopeMode, files, truncated: false };
    },
    searchProject(id, { query, regex = false, caseSensitive = false, prefix = '', limit = 50 }) {
      const project = this.getProject(id);
      const root = projectRoot(project);
      const scopeMode = projectScopeMode(project);
      const scope = new Set(project.files);
      prefix = normalizeFile(prefix);
      if (prefix && !isProjectPath(prefix.replace(/\/$/, ''))) throw new Error('Use a project-relative prefix.');
      limit = boundedLimit(limit, 100);
      if (typeof query !== 'string' || !query.length) throw new Error('A search query is required.');
      let pattern;
      try {
        pattern = new RegExp(regex ? query : query.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&'), caseSensitive ? 'gu' : 'giu');
      } catch { throw new Error('Invalid regular expression.'); }
      const matches = [];
      let totalMatches = 0;
      let filesMatched = 0;
      for (const name of new Set(gitFiles(root))) {
        if (!name.startsWith(prefix) || !isProjectPath(name) || (scopeMode === 'files' && !scope.has(name))) continue;
        let source;
        try {
          if ((checkTargetLocation(root, name)?.size ?? Infinity) > 256 * 1024) continue;
          source = readFile(root, name, 256 * 1024).text;
        } catch { continue; }
        const lines = source.split(/\r?\n/);
        const hits = [];
        const remaining = limit - matches.length;
        const count = regex
          ? searchLines.runInNewContext({ lines, pattern, hits, remaining }, { timeout: 500 })
          : scan(lines, pattern, hits, remaining);
        if (!count) continue;
        totalMatches += count;
        filesMatched++;
        if (!hits.length) continue;
        const safeLines = !/-----BEGIN /i.test(source) ? lines : source.replace(pem, (block) => block.replace(/[^\r\n]+/g, '[redacted]')).split(/\r?\n/);
        let lastIndex, safe;
        for (const [index, offset] of hits) {
          if (lastIndex !== index) safe = sanitizeGatewayText(safeLines[index], [root]);
          lastIndex = index;
          const start = Math.max(0, Math.min(offset - 40, safe.length - 120));
          matches.push({ path: name, line: index + 1, column: offset + 1, preview: safe.slice(start, start + 120) });
        }
      }
      return { projectId: id, scopeMode, query, regex, totalMatches, filesMatched, truncated: totalMatches > matches.length, matches };
    },
    getProjectGitStatus(id, { commitLimit = 5 } = {}) {
      const project = this.getProject(id);
      const root = projectRoot(project);
      commitLimit = boundedLimit(commitLimit, 20);
      const git = (...args) => execFileSync('git', ['--no-optional-locks', ...args], {
        cwd: root, encoding: 'utf8', windowsHide: true, timeout: 10_000, maxBuffer: 32 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const entries = git('status', '--porcelain=v2', '--branch', '--no-renames', '-z', '-uall').split('\0');
      const scope = new Set(project.files);
      const changedPaths = [];
      let branch = '', headShort = '', modifiedCount = 0, stagedCount = 0, untrackedCount = 0;
      for (const entry of entries) {
        if (entry.startsWith('# branch.head ')) branch = entry.slice(14);
        if (entry.startsWith('# branch.oid ') && !entry.endsWith('(initial)')) headShort = entry.slice(13, 20);
        if (!entry || entry.startsWith('#')) continue;
        const untracked = entry.startsWith('? ');
        const name = untracked ? entry.slice(2) : entry.split(' ').slice(entry.startsWith('u ') ? 10 : 8).join(' ');
        if (untracked) untrackedCount++;
        else {
          if (entry[2] !== '.') stagedCount++;
          if (entry[3] !== '.') modifiedCount++;
        }
        if (changedPaths.length < 50 && isProjectPath(name) && (projectScopeMode(project) === 'repo' || scope.has(name))) {
          changedPaths.push(name);
        }
      }
      const recentCommits = headShort ? git('log', '--no-show-signature', '--format=%h%x00%cI%x00%s', '-n', String(commitLimit))
        .trimEnd().split('\n').map((line) => {
          const [hash, date, subject] = line.split('\0');
          return { hash, date, subject: sanitizeGatewayText(subject, [root]).slice(0, 120) };
        }) : [];
      return { projectId: id, branch, headShort, clean: !(modifiedCount || stagedCount || untrackedCount),
        modifiedCount, untrackedCount, stagedCount, changedPaths, recentCommits };
    },
    setAllowedVerifyCommands(id, commands) {
      const project = this.getProject(id);
      if (!project) throw new Error('Unknown project.');
      project.allowedVerifyCommands = [...new Set(commands.map((command) => verifyTokens(command).join(' ')))];
      writeJson(projectFile(id), project);
      return project.allowedVerifyCommands;
    },
    getTask: (id) => readJson(taskFile(id)),
    putTask: (task) => writeJson(taskFile(task.id), task),
    listAwaitingApprovals() {
      return allTasks().filter((task) => task.status === 'awaiting_approval');
    },
    listPendingWorktrees() {
      const tasks = allTasks();
      // A continuation owns the worktree once its path has been persisted, including after an interruption.
      const resumed = new Set(tasks.filter((task) => task.worktreePath).map((task) => task.resumedFromTaskId));
      return tasks.filter((task) => task.worktreeStatus === 'pending_review' && !resumed.has(task.id));
    },
    listTasks({ projectId, status, limit = 20 } = {}) {
      limit = boundedLimit(limit, 100);
      const pending = status === 'pending_review';
      const rows = (pending ? this.listPendingWorktrees() : allTasks())
        .filter((task) => (!projectId || task.projectId === projectId) && (pending || !status || task.status === status))
        .map((task) => ({ task, time: Date.parse(task.updatedAt ?? task.createdAt) || fs.statSync(taskFile(task.id)).mtimeMs }))
        .sort((a, b) => b.time - a.time);
      return { tasks: rows.slice(0, limit).map(({ task }) => task), total: rows.length, truncated: rows.length > limit };
    },
    approve(id, account) {
      const task = readJson(taskFile(id));
      if (task?.status !== 'awaiting_approval' || task.account !== account) {
        throw new Error('This task has no pending approval for this AGY account.');
      }
      writeJson(approvalFile(id), { account, request: task.approvalRequest });
    },
    isApproved(task) {
      const approval = readJson(approvalFile(task.id));
      return Boolean(approval && approval.account === task.account && approval.request === task.approvalRequest);
    },
    getThreshold: (id) => readJson(accountFile(id))?.weeklyThreshold ?? 25,
    setThreshold(id, weeklyThreshold) {
      if (!Number.isInteger(weeklyThreshold) || weeklyThreshold < 0 || weeklyThreshold > 100) {
        throw new Error('Weekly threshold must be an integer from 0 to 100.');
      }
      writeJson(accountFile(id), { weeklyThreshold });
    },
  };
}
