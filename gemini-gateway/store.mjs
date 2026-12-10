import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const projectIdPattern = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const taskIdPattern = /^T-[a-f0-9]{16}$/;
const safeRelativePath = /^(?!\/)(?!.*(?:^|\/)\.{1,2}(?:\/|$))[\p{L}\p{N}_. /@+-]+$/u;
const excludedPath = /(?:^|\/)(?:\.(?:git|gemini|codex|agents|aws|ssh|env)(?:\/|\.|$)|agents\.md(?:\/|$))/i;
const maxFileBytes = 32_768;
const maxTotalBytes = 64_000;
export const normalizeFile = (name) => name.replaceAll('\\', '/');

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

function readFile(root, name) {
  if (!safeRelativePath.test(name) || excludedPath.test(name) || path.posix.normalize(name) !== name) {
    throw new Error('Use project-relative paths to source or documentation files.');
  }
  const file = path.join(root, name);
  const before = fs.lstatSync(file, { bigint: true });
  if (!before.isFile() || fs.realpathSync.native(file) !== file) throw new Error('File location has changed.');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) throw new Error('File location has changed.');
    if (opened.size > BigInt(maxFileBytes)) throw new Error(`${name}: ${opened.size} bytes exceeds the ${maxFileBytes}-byte file limit.`);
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

export function readProjectFiles(project, selectedFiles) {
  const root = fs.realpathSync(project.root);
  if (root !== project.root) throw new Error('Repository location has changed.');
  const files = selectedFiles.map(normalizeFile).map((name) => {
    if (!project.files.includes(name)) throw new Error('File is outside the registered scope.');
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
  return {
    getProject: (id) => readJson(projectFile(id)),
    listProjects() {
      return listFiles(projectsDir)
        .filter((name) => name.endsWith('.json')).sort()
        .map((name) => readJson(path.join(projectsDir, name)));
    },
    registerProject(id, directory, patterns, operation = 'replace') {
      const location = fs.realpathSync(directory);
      const git = (args) => execFileSync('git', args, { cwd: location, encoding: 'utf8', windowsHide: true, timeout: 10_000 });
      const root = fs.realpathSync(git(['rev-parse', '--show-toplevel']).trim());
      if (location !== root) throw new Error('Select the root of a Git repository.');
      if (!patterns.length) throw new Error('Specify at least one tracked file or glob.');
      const existing = readJson(projectFile(id));
      const matched = new Set();
      for (const pattern of patterns.map(normalizeFile)) {
        if (!safeRelativePath.test(pattern.replace(/[*?]/g, 'x')) || excludedPath.test(pattern)) {
          throw new Error('Use project-relative paths to source or documentation files.');
        }
        const glob = /[*?]/.test(pattern);
        // Literal removal also works after a file has been deleted from Git.
        const names = operation === 'remove' && !glob ? [pattern]
          : git(['ls-files', '--cached', '-z', '--', `:(${glob ? 'glob' : 'literal'})${pattern}`]).split('\0').filter(Boolean)
            .filter((name) => glob || name === pattern);
        if (!names.length) throw new Error(`No Git-tracked files matched ${pattern}.`);
        for (const name of names) matched.add(name);
      }
      if (existing && existing.root !== root) throw new Error('Use a new project ID for a different repository.');
      if (operation !== 'replace' && !existing) throw new Error('Unknown project.');
      let files = [...matched];
      if (operation === 'add') files = [...new Set([...existing.files, ...matched])];
      if (operation === 'remove') files = existing.files.filter((name) => !matched.has(name));
      const project = { id, root, files };
      const preview = this.previewProject(project);
      writeJson(projectFile(id), project);
      return { ...preview, matchedFiles: [...matched] };
    },
    previewProject(project) {
      if (!project) throw new Error('Unknown project.');
      const sizes = project.files.map((name) => readProjectFiles(project, [name])[0].bytes);
      return { ...project, totalBytes: sizes.reduce((sum, size) => sum + size, 0) };
    },
    getTask: (id) => readJson(taskFile(id)),
    putTask: (task) => writeJson(taskFile(task.id), task),
    listAwaitingApprovals() {
      return listFiles(tasksDir)
        .filter((name) => name.endsWith('.json') && taskIdPattern.test(name.slice(0, -5)))
        .map((name) => readJson(path.join(tasksDir, name)))
        .filter((task) => task?.status === 'awaiting_approval');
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
