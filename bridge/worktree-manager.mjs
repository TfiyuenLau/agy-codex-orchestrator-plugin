import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isWindows, linkDir, spawnSafe, toFileUri } from './platform.mjs';
import { sanitizeId, writeAtomicJson } from './state-store.mjs';

const MAX_GIT_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_BASELINE_SCAN_ENTRIES = 10_000;
const BASELINE_IGNORED_DIRS = new Set(['.git', 'node_modules']);

function normalizeBaselineTargets(cwd, targetFiles) {
  const targets = new Set();
  for (const target of Array.isArray(targetFiles) ? targetFiles : []) {
    const relative = path.relative(cwd, path.resolve(cwd, target));
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
    targets.add(relative.split(path.sep).join('/') || '.');
  }
  return [...targets];
}

function collectBaselineFiles(cwd, targets, runsDir) {
  const files = new Map();
  const visitedDirs = new Set();
  const ignoredDir = path.resolve(runsDir);
  let entriesScanned = 0;

  function scanDirectory(absolute, relative) {
    const pending = [{ absolute, relative }];
    while (pending.length) {
      const directory = pending.pop();
      if (visitedDirs.has(directory.absolute) || directory.absolute === ignoredDir) continue;
      visitedDirs.add(directory.absolute);
      const dir = fs.opendirSync(directory.absolute);
      try {
        for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
          entriesScanned += 1;
          if (entriesScanned > MAX_BASELINE_SCAN_ENTRIES) {
            throw new Error(`Non-git baseline scan exceeded ${MAX_BASELINE_SCAN_ENTRIES} directory entries.`);
          }
          if (BASELINE_IGNORED_DIRS.has(entry.name.toLowerCase())) continue;
          const childAbsolute = path.join(directory.absolute, entry.name);
          const childRelative = path.posix.join(directory.relative, entry.name);
          if (entry.isDirectory()) pending.push({ absolute: childAbsolute, relative: childRelative });
          if (entry.isFile()) files.set(childRelative, childAbsolute);
        }
      } finally {
        dir.closeSync();
      }
    }
  }

  for (const relative of targets) {
    const absolute = path.resolve(cwd, relative);
    // Check ancestors as well as the final component before reading an explicit target.
    let throughSymlink = false;
    for (let parent = path.dirname(absolute); parent !== path.dirname(parent); parent = path.dirname(parent)) {
      if (parent === cwd || absolute === cwd) break;
      if (isSymlinkPath(parent)) {
        throughSymlink = true;
        break;
      }
    }
    if (throughSymlink) continue;
    let stat;
    try {
      stat = fs.lstatSync(absolute);
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    }
    if (stat?.isDirectory()) {
      if (!relative.split('/').some((part) => BASELINE_IGNORED_DIRS.has(part.toLowerCase()))) {
        scanDirectory(absolute, relative);
      }
    } else if (!stat || stat.isFile()) {
      files.set(relative, stat ? absolute : null);
    }
  }
  return files;
}

function sha256(content) {
  return createHash('sha256').update(content).digest('hex');
}

function isBinary(content) {
  return content !== null && (content.includes(0) || !isUtf8(content));
}

function commonLineLengths(oldLines, newLines, oldStart, oldEnd, newStart, newEnd, reverse) {
  const width = newEnd - newStart;
  const lengths = new Uint32Array(width + 1);
  for (let oldOffset = 0; oldOffset < oldEnd - oldStart; oldOffset += 1) {
    const oldLine = oldLines[reverse ? oldEnd - oldOffset - 1 : oldStart + oldOffset];
    let diagonal = 0;
    for (let col = 1; col <= width; col += 1) {
      const newLine = newLines[reverse ? newEnd - col : newStart + col - 1];
      const above = lengths[col];
      lengths[col] = oldLine === newLine ? diagonal + 1 : Math.max(above, lengths[col - 1]);
      diagonal = above;
    }
  }
  return lengths;
}

// Find a longest common subsequence in linear working space.
function collectCommonLines(oldLines, newLines, start, oldEnd, newEnd) {
  const matches = [];

  function findSplit(oldStart, oldMiddle, oldLimit, newStart, newLimit) {
    const left = commonLineLengths(oldLines, newLines, oldStart, oldMiddle, newStart, newLimit, false);
    const right = commonLineLengths(oldLines, newLines, oldMiddle, oldLimit, newStart, newLimit, true);
    let best = 0;
    let split = -1;
    for (let offset = 0; offset < left.length; offset += 1) {
      const length = left[offset] + right[left.length - offset - 1];
      if (length > best) {
        best = length;
        split = newStart + offset;
      }
    }
    return split;
  }

  function visit(oldStart, oldLimit, newStart, newLimit) {
    if (oldStart === oldLimit || newStart === newLimit) return;
    if (oldStart + 1 === oldLimit) {
      const match = newLines.indexOf(oldLines[oldStart], newStart);
      if (match !== -1 && match < newLimit) matches.push([oldStart, match]);
      return;
    }
    const middle = oldStart + Math.floor((oldLimit - oldStart) / 2);
    const split = findSplit(oldStart, middle, oldLimit, newStart, newLimit);
    if (split === -1) return;
    visit(oldStart, middle, newStart, split);
    visit(middle, oldLimit, split, newLimit);
  }

  visit(start, oldEnd, start, newEnd);
  return matches;
}

function buildBaselineFileDiff(relative, before, after) {
  const oldLabel = before === null ? '/dev/null' : `a/${relative}`;
  const newLabel = after === null ? '/dev/null' : `b/${relative}`;
  const patch = [`diff --git a/${relative} b/${relative}`];
  if (before === null) patch.push('new file mode 100644');
  if (after === null) patch.push('deleted file mode 100644');
  if (isBinary(before) || isBinary(after)) {
    patch.push(`Binary files ${oldLabel} and ${newLabel} differ`);
    return { diff: patch.join('\n') + '\n', insertions: 0, deletions: 0 };
  }

  const oldLines = before?.toString('utf8').match(/[^\n]*\n|[^\n]+$/g) || [];
  const newLines = after?.toString('utf8').match(/[^\n]*\n|[^\n]+$/g) || [];
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) start += 1;
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd -= 1;
    newEnd -= 1;
  }

  const oldCount = oldEnd - start;
  const newCount = newEnd - start;
  const matches = collectCommonLines(oldLines, newLines, start, oldEnd, newEnd);

  if (oldCount || newCount) {
    patch.push(`--- ${oldLabel}`, `+++ ${newLabel}`);
    patch.push(`@@ -${oldCount ? start + 1 : start},${oldCount} +${newCount ? start + 1 : start},${newCount} @@`);
    const appendLine = (prefix, line) => {
      const hasNewline = line.endsWith('\n');
      patch.push(prefix + (hasNewline ? line.slice(0, -1) : line));
      if (!hasNewline) patch.push('\\ No newline at end of file');
    };
    let old = start;
    let current = start;
    for (const [oldMatch, newMatch] of [...matches, [oldEnd, newEnd]]) {
      while (old < oldMatch) appendLine('-', oldLines[old++]);
      while (current < newMatch) appendLine('+', newLines[current++]);
      if (oldMatch === oldEnd) break;
      appendLine(' ', oldLines[old++]);
      current += 1;
    }
  }
  return {
    diff: patch.join('\n') + '\n',
    insertions: newCount - matches.length,
    deletions: oldCount - matches.length,
  };
}

function summarizeFileBackup(cwd, baseline, runsDir) {
  const currentFiles = collectBaselineFiles(path.resolve(cwd), baseline.targetFiles, runsDir);
  const paths = new Set([...Object.keys(baseline.baselineFiles), ...currentFiles.keys()]);
  const filesChanged = [];
  const stats = [];
  const diffs = [];
  let insertions = 0;
  let deletions = 0;
  for (const relative of [...paths].sort()) {
    const original = Object.hasOwn(baseline.baselineFiles, relative) ? baseline.baselineFiles[relative] : null;
    const currentPath = currentFiles.get(relative);
    const current = currentPath ? fs.readFileSync(currentPath) : null;
    if ((current === null ? null : sha256(current)) === (original?.sha256 ?? null)) continue;

    const before = original?.existed ? fs.readFileSync(original.backupPath) : null;
    const change = buildBaselineFileDiff(relative, before, current);
    filesChanged.push(relative);
    stats.push(` ${relative} | +${change.insertions} -${change.deletions}`);
    diffs.push(change.diff);
    insertions += change.insertions;
    deletions += change.deletions;
  }
  return { filesChanged, diffStat: stats.join('\n'), fullDiff: diffs.join(''), insertions, deletions };
}

/**
 * Runs a git command safely without shell invocation, returning stdout/stderr/exitCode.
 */
function runGit(args, cwd, { stdin = null, allowFailure = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnSafe('git', args, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      useShell: false,
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutLen = 0;

    child.stdout.on('data', (chunk) => {
      if (stdoutLen < MAX_GIT_OUTPUT_BYTES) {
        stdoutChunks.push(chunk);
        stdoutLen += chunk.length;
      }
    });

    child.stderr.on('data', (chunk) => {
      stderrChunks.push(chunk);
    });

    child.on('error', (err) => {
      if (allowFailure) {
        resolve({ exitCode: -1, stdout: '', stderr: err.message, error: err });
      } else {
        reject(err);
      }
    });

    child.on('close', (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (code === 0 || allowFailure) {
        resolve({ exitCode: code ?? 1, stdout, stderr });
      } else {
        const err = new Error(`git ${args[0]} failed (exit ${code}): ${stderr.trim() || stdout.trim()}`);
        err.exitCode = code;
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      }
    });

    if (stdin !== null && stdin !== undefined) {
      child.stdin.write(stdin);
    }
    child.stdin.end();
  });
}

function isSymlinkPath(fullPath) {
  try {
    return fs.lstatSync(fullPath).isSymbolicLink();
  } catch {
    return false;
  }
}

function buildUntrackedFileDiff(repoDir, relPosixPath) {
  const fullPath = path.join(repoDir, ...relPosixPath.split('/'));
  let stat;
  try {
    stat = fs.lstatSync(fullPath);
  } catch {
    return { diff: '', insertions: 0 };
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    return { diff: '', insertions: 0 };
  }

  let buf;
  try {
    buf = fs.readFileSync(fullPath);
  } catch {
    return { diff: '', insertions: 0 };
  }

  // Binary file detection (contains NUL byte)
  if (buf.includes(0)) {
    return {
      diff: [
        `diff --git a/${relPosixPath} b/${relPosixPath}`,
        'new file mode 100644',
        `Binary files /dev/null and b/${relPosixPath} differ`,
        '',
      ].join('\n'),
      insertions: 0,
    };
  }

  const text = buf.toString('utf8');
  if (text.length === 0) {
    return {
      diff: [
        `diff --git a/${relPosixPath} b/${relPosixPath}`,
        'new file mode 100644',
        '',
      ].join('\n'),
      insertions: 0,
    };
  }

  const endsWithNewline = text.endsWith('\n');
  const rawLines = text.split('\n');
  if (endsWithNewline) rawLines.pop();

  const lines = [
    `diff --git a/${relPosixPath} b/${relPosixPath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${relPosixPath}`,
    `@@ -0,0 +1,${rawLines.length} @@`,
    ...rawLines.map((l) => `+${l}`),
  ];
  if (!endsWithNewline) {
    lines.push('\\ No newline at end of file');
  }
  lines.push('');

  return {
    diff: lines.join('\n'),
    insertions: rawLines.length,
  };
}

function detectPythonVenvBin(baseDir) {
  const subDir = isWindows ? 'Scripts' : 'bin';
  for (const name of ['.venv', 'venv']) {
    const candidate = path.join(baseDir, name, subDir);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function extractPatchFilePaths(patchText) {
  const paths = new Set();
  for (const line of patchText.split(/\r?\n/)) {
    const m = line.match(/^diff --git a\/(.+?) b\/(.+?)$/);
    if (m) {
      paths.add(m[1].replace(/^"|"$/g, ''));
      paths.add(m[2].replace(/^"|"$/g, ''));
    }
  }
  return [...paths];
}

export function createWorktreeManager(stateStore) {
  function getMetaPath(jobId) {
    return path.join(stateStore.getWorktreesDir(), `${sanitizeId(jobId)}.meta.json`);
  }

  function readMetaByPath(metaFilePath) {
    try {
      return JSON.parse(fs.readFileSync(metaFilePath, 'utf8'));
    } catch {
      return null;
    }
  }

  function findMetaByWorktreePath(worktreePath) {
    const dir = stateStore.getWorktreesDir();
    if (!fs.existsSync(dir)) return null;
    const resolvedTarget = path.resolve(worktreePath);
    for (const entry of fs.readdirSync(dir)) {
      if (!entry.endsWith('.meta.json')) continue;
      const metaFile = path.join(dir, entry);
      const meta = readMetaByPath(metaFile);
      if (meta && meta.worktreePath && path.resolve(meta.worktreePath) === resolvedTarget) {
        return { meta, metaFile };
      }
    }
    return null;
  }

  async function isGitRepo(cwd) {
    if (!cwd || !fs.existsSync(cwd)) return false;
    const res = await runGit(['rev-parse', '--is-inside-work-tree'], cwd, { allowFailure: true });
    return res.exitCode === 0 && res.stdout.trim() === 'true';
  }

  async function hasHeadCommit(cwd) {
    const res = await runGit(['rev-parse', '--verify', 'HEAD'], cwd, { allowFailure: true });
    return res.exitCode === 0;
  }

  /**
   * Creates a zero-side-effect baseline snapshot before non-isolated edits:
   * - Git repos: `git stash create` (does not touch working tree or refs/stash)
   * - Non-git dirs: hashes and backs up explicit files and files under target directories.
   */
  async function createBaselineSnapshot(cwd, targetFiles = [], jobId = `job-${Date.now()}`) {
    if (await isGitRepo(cwd)) {
      const hasHead = await hasHeadCommit(cwd);
      if (!hasHead) {
        return { type: 'git_stash', ref: null, clean: true, jobId, cwd };
      }
      const res = await runGit(['stash', 'create', `codex-baseline-${sanitizeId(jobId)}`], cwd, {
        allowFailure: true,
      });
      const ref = res.exitCode === 0 ? res.stdout.trim() || null : null;
      return {
        type: 'git_stash',
        ref,
        clean: !ref,
        jobId,
        cwd,
      };
    }

    const runsDir = stateStore.getRunsDir();
    const backupDir = path.join(runsDir, 'baselines', sanitizeId(jobId));
    const targets = normalizeBaselineTargets(cwd, targetFiles);
    const currentFiles = collectBaselineFiles(path.resolve(cwd), targets, runsDir);
    fs.mkdirSync(backupDir, { recursive: true });
    const backedUpFiles = [];
    const baselineFiles = new Map();

    for (const [relative, absolute] of currentFiles) {
      if (!absolute) {
        baselineFiles.set(relative, { existed: false, sha256: null, backupPath: null });
        continue;
      }
      const content = fs.readFileSync(absolute);
      const backupPath = path.join(backupDir, relative);
      fs.mkdirSync(path.dirname(backupPath), { recursive: true });
      fs.writeFileSync(backupPath, content);
      baselineFiles.set(relative, { existed: true, sha256: sha256(content), backupPath });
      backedUpFiles.push(relative);
    }

    return {
      type: 'file_backup',
      backupDir,
      files: backedUpFiles,
      baselineFiles: Object.fromEntries(baselineFiles),
      targetFiles: targets,
      jobId,
      cwd,
    };
  }

  /**
   * Creates an isolated git worktree at `$PLUGIN_DATA/worktrees/<jobId>`, carries
   * over tracked uncommitted changes as a detached baseline commit, links
   * `node_modules` via `platform.linkDir`, and detects Python `.venv`.
   */
  async function createIsolatedWorktree(cwd, jobId) {
    if (!(await isGitRepo(cwd))) {
      throw new Error(`Cannot create isolated worktree: "${cwd}" is not a git repository.`);
    }
    if (!(await hasHeadCommit(cwd))) {
      throw new Error(`Cannot create isolated worktree: "${cwd}" has no commits yet.`);
    }

    const topRes = await runGit(['rev-parse', '--show-toplevel'], cwd);
    const repoRoot = path.resolve(topRes.stdout.trim());
    const relSubdir = path.relative(repoRoot, path.resolve(cwd));

    const safeJobId = sanitizeId(jobId);
    const worktreesDir = stateStore.getWorktreesDir();
    const worktreePath = path.join(worktreesDir, safeJobId);

    if (fs.existsSync(worktreePath)) {
      await discardWorktree(repoRoot, worktreePath);
    }

    await runGit(['worktree', 'add', '--detach', worktreePath, 'HEAD'], repoRoot);

    // Carry over tracked uncommitted diff (staged + unstaged) from main repo into the worktree
    const dirtyRes = await runGit(['diff', 'HEAD', '--binary'], repoRoot, { allowFailure: true });
    let baselineDirty = false;
    if (dirtyRes.exitCode === 0 && dirtyRes.stdout.length > 0) {
      const applyRes = await runGit(['apply', '--whitespace=nowarn'], worktreePath, {
        stdin: dirtyRes.stdout,
        allowFailure: true,
      });
      if (applyRes.exitCode !== 0) {
        await runGit(['apply', '--3way', '--whitespace=nowarn'], worktreePath, {
          stdin: dirtyRes.stdout,
        });
      }
      // Commit baseline onto detached HEAD so future diffs in worktree reflect ONLY Codex edits
      await runGit(
        [
          '-c', 'user.name=codex-worktree',
          '-c', 'user.email=codex-worktree@local',
          'commit', '-a', '-m', `codex-worktree-baseline-${safeJobId}`,
          '--no-verify', '--no-gpg-sign',
        ],
        worktreePath,
      );
      baselineDirty = true;
    }

    // Reuse dependencies without reinstalling
    const linkedPaths = [];
    const rootNodeModules = path.join(repoRoot, 'node_modules');
    const wtNodeModules = path.join(worktreePath, 'node_modules');
    if (linkDir(rootNodeModules, wtNodeModules)) {
      linkedPaths.push('node_modules');
    }

    const worktreeCwd = relSubdir ? path.join(worktreePath, relSubdir) : worktreePath;
    if (relSubdir) {
      const subNodeModules = path.join(cwd, 'node_modules');
      const wtSubNodeModules = path.join(worktreeCwd, 'node_modules');
      if (linkDir(subNodeModules, wtSubNodeModules)) {
        linkedPaths.push(path.posix.join(relSubdir.replace(/\\/g, '/'), 'node_modules'));
      }
    }

    const extraPath = detectPythonVenvBin(cwd) || detectPythonVenvBin(repoRoot);

    const meta = {
      jobId,
      safeJobId,
      cwd: path.resolve(cwd),
      repoRoot,
      worktreePath,
      worktreeCwd,
      linkedPaths,
      extraPath,
      baselineDirty,
      createdAt: new Date().toISOString(),
    };
    writeAtomicJson(getMetaPath(jobId), meta);

    return {
      worktreePath,
      worktreeCwd,
      repoRoot,
      extraPath,
      linkedPaths,
      baselineDirty,
    };
  }

  /**
   * Lists untracked non-ignored files in a git directory while excluding
   * dependency junctions/symlinks (e.g. linked `node_modules`).
   */
  async function listRealUntrackedFiles(targetDir, linkedPaths = []) {
    const untrackedRes = await runGit(
      ['ls-files', '--others', '--exclude-standard'],
      targetDir,
      { allowFailure: true },
    );
    if (untrackedRes.exitCode !== 0 || !untrackedRes.stdout.trim()) {
      return [];
    }

    const linkedSet = new Set(linkedPaths.map((p) => p.replace(/\\/g, '/').replace(/\/+$/, '')));
    const files = [];

    for (const raw of untrackedRes.stdout.split(/\r?\n/)) {
      const rel = raw.trim().replace(/\\/g, '/');
      if (!rel) continue;

      // Skip linked node_modules or any path inside a linked directory
      let insideLinked = false;
      for (const lp of linkedSet) {
        if (rel === lp || rel.startsWith(`${lp}/`)) {
          insideLinked = true;
          break;
        }
      }
      if (insideLinked) continue;

      const topSegment = rel.split('/')[0];
      if (topSegment === 'node_modules' && isSymlinkPath(path.join(targetDir, 'node_modules'))) {
        continue;
      }

      const full = path.join(targetDir, ...rel.split('/'));
      if (isSymlinkPath(full)) continue;
      files.push(rel);
    }

    return files;
  }

  /**
   * Returns `{ filesChanged, diffStat, fullDiff, insertions, deletions }` for
   * `worktreePath` (if provided) or `cwd`. Includes untracked non-ignored files
   * in git repos and compares against a file backup baseline in non-git dirs.
   * Non-mutating: does not alter the git index.
   */
  async function getDiffSummary(cwd, worktreePath = null, baseline = null) {
    const targetDir = worktreePath || cwd;
    if (!(await isGitRepo(targetDir))) {
      if (baseline?.type === 'file_backup') {
        return summarizeFileBackup(targetDir, baseline, stateStore.getRunsDir());
      }
      return {
        filesChanged: [],
        diffStat: '',
        fullDiff: '',
        insertions: 0,
        deletions: 0,
      };
    }

    const foundMeta = worktreePath ? findMetaByWorktreePath(worktreePath) : null;
    const linkedPaths = foundMeta?.meta?.linkedPaths || [];
    const hasHead = await hasHeadCommit(targetDir);
    const diffBaseArgs = hasHead ? ['HEAD'] : [];

    const [numstatRes, statRes, diffRes, untrackedFiles] = await Promise.all([
      runGit(['diff', '--numstat', ...diffBaseArgs], targetDir, { allowFailure: true }),
      runGit(['diff', '--stat', ...diffBaseArgs], targetDir, { allowFailure: true }),
      runGit(['diff', ...diffBaseArgs], targetDir, { allowFailure: true }),
      listRealUntrackedFiles(targetDir, linkedPaths),
    ]);

    const filesSet = new Set();
    let insertions = 0;
    let deletions = 0;

    if (numstatRes.exitCode === 0 && numstatRes.stdout.trim()) {
      for (const line of numstatRes.stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const parts = line.split('\t');
        if (parts.length < 3) continue;
        const ins = parts[0] === '-' ? 0 : Number.parseInt(parts[0], 10) || 0;
        const del = parts[1] === '-' ? 0 : Number.parseInt(parts[1], 10) || 0;
        const filePath = parts.slice(2).join('\t').trim();
        insertions += ins;
        deletions += del;
        if (filePath) filesSet.add(filePath);
      }
    }

    const diffParts = [];
    if (diffRes.exitCode === 0 && diffRes.stdout) {
      diffParts.push(diffRes.stdout.endsWith('\n') ? diffRes.stdout : `${diffRes.stdout}\n`);
    }

    const untrackedStatLines = [];
    for (const rel of untrackedFiles) {
      filesSet.add(rel);
      const { diff, insertions: addedLines } = buildUntrackedFileDiff(targetDir, rel);
      insertions += addedLines;
      if (diff) diffParts.push(diff);
      untrackedStatLines.push(` ${rel} | ${addedLines} ${'+'.repeat(Math.min(20, Math.max(1, addedLines)))} (new)`);
    }

    const statParts = [];
    if (statRes.exitCode === 0 && statRes.stdout.trim()) {
      statParts.push(statRes.stdout.trimEnd());
    }
    if (untrackedStatLines.length > 0) {
      statParts.push(untrackedStatLines.join('\n'));
    }

    return {
      filesChanged: [...filesSet],
      diffStat: statParts.join('\n'),
      fullDiff: diffParts.join(''),
      insertions,
      deletions,
    };
  }

  /**
   * Generates a complete patch from the isolated worktree (tracked + untracked
   * files) and merges it into `cwd` via `git apply --3way`.
   * On clean merge: discards worktree and returns `{ merged: true, conflict: false, filesChanged }`.
   * On conflict: restores main repo files without corruption, preserves worktree,
   * and returns `{ merged: false, conflict: true, worktreePath, error }`.
   */
  async function mergeWorktree(cwd, worktreePath, jobId = null) {
    if (!worktreePath || !fs.existsSync(worktreePath)) {
      return {
        merged: false,
        conflict: false,
        worktreePath,
        error: `Worktree path does not exist: ${worktreePath}`,
      };
    }

    const topRes = await runGit(['rev-parse', '--show-toplevel'], cwd);
    const repoRoot = path.resolve(topRes.stdout.trim());

    const foundMeta = findMetaByWorktreePath(worktreePath);
    const linkedPaths = foundMeta?.meta?.linkedPaths || [];
    const untrackedFiles = await listRealUntrackedFiles(worktreePath, linkedPaths);

    // Stage intent-to-add inside the isolated worktree so `git diff HEAD --binary`
    // captures new files (including binary & exact EOF handling) natively.
    if (untrackedFiles.length > 0) {
      await runGit(['add', '-N', '--', ...untrackedFiles], worktreePath, { allowFailure: true });
    }

    const patchRes = await runGit(['diff', 'HEAD', '--binary'], worktreePath);
    const patch = patchRes.stdout;
    const summary = await getDiffSummary(cwd, worktreePath);

    if (!patch || !patch.trim()) {
      await discardWorktree(repoRoot, worktreePath, jobId || foundMeta?.meta?.jobId);
      return {
        merged: true,
        conflict: false,
        filesChanged: [],
        insertions: 0,
        deletions: 0,
      };
    }

    // Fast path: verify clean apply first without touching main working tree
    const checkRes = await runGit(['apply', '--check', '--whitespace=nowarn'], repoRoot, {
      stdin: patch,
      allowFailure: true,
    });

    if (checkRes.exitCode === 0) {
      await runGit(['apply', '--whitespace=nowarn'], repoRoot, { stdin: patch });
      await discardWorktree(repoRoot, worktreePath, jobId || foundMeta?.meta?.jobId);
      return {
        merged: true,
        conflict: false,
        filesChanged: summary.filesChanged,
        insertions: summary.insertions,
        deletions: summary.deletions,
      };
    }

    // Fallback: attempt 3-way merge while snapshotting affected files so a conflict
    // NEVER leaves conflict markers or corrupts the main repository.
    const affectedRelPaths = extractPatchFilePaths(patch);
    const preMergeBackups = new Map();
    for (const rel of affectedRelPaths) {
      const abs = path.join(repoRoot, ...rel.split('/'));
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        preMergeBackups.set(rel, fs.readFileSync(abs));
      } else {
        preMergeBackups.set(rel, null);
      }
    }

    const threeWayRes = await runGit(['apply', '--3way', '--whitespace=nowarn'], repoRoot, {
      stdin: patch,
      allowFailure: true,
    });

    if (threeWayRes.exitCode === 0) {
      // Unstage any index entries touched by --3way so main repo stays clean working-tree edits
      if (affectedRelPaths.length > 0) {
        await runGit(['reset', 'HEAD', '--', ...affectedRelPaths], repoRoot, { allowFailure: true });
      }
      await discardWorktree(repoRoot, worktreePath, jobId || foundMeta?.meta?.jobId);
      return {
        merged: true,
        conflict: false,
        filesChanged: summary.filesChanged,
        insertions: summary.insertions,
        deletions: summary.deletions,
      };
    }

    // Conflict occurred: rollback index & affected files cleanly and PRESERVE worktree
    if (affectedRelPaths.length > 0) {
      await runGit(['reset', 'HEAD', '--', ...affectedRelPaths], repoRoot, { allowFailure: true });
    }
    for (const [rel, originalBuf] of preMergeBackups.entries()) {
      const abs = path.join(repoRoot, ...rel.split('/'));
      if (originalBuf === null) {
        try {
          fs.rmSync(abs, { force: true });
        } catch {
          // Ignore cleanup errors
        }
      } else {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, originalBuf);
      }
    }

    return {
      merged: false,
      conflict: true,
      worktreePath,
      filesChanged: summary.filesChanged,
      error: (threeWayRes.stderr || checkRes.stderr || '3-way merge conflict').trim(),
    };
  }

  /**
   * Safely removes a worktree (unlinking junctions first on Windows) and prunes git metadata.
   */
  async function discardWorktree(cwd, worktreePath, jobId = null) {
    if (!worktreePath) return { discarded: false, worktreePath: null };
    const resolvedWt = path.resolve(worktreePath);
    const foundMeta = findMetaByWorktreePath(resolvedWt);
    const metaJobId = jobId || foundMeta?.meta?.jobId;
    const repoDir = foundMeta?.meta?.repoRoot || cwd;

    // Remove junctions/symlinks first so removal never walks into real node_modules
    const linkedPaths = foundMeta?.meta?.linkedPaths || ['node_modules'];
    for (const rel of linkedPaths) {
      const linkFull = path.join(resolvedWt, ...rel.split('/'));
      if (isSymlinkPath(linkFull)) {
        try {
          fs.unlinkSync(linkFull);
        } catch {
          try {
            fs.rmSync(linkFull, { force: true });
          } catch {
            // Continue
          }
        }
      }
    }

    if (repoDir && (await isGitRepo(repoDir))) {
      await runGit(['worktree', 'remove', '--force', resolvedWt], repoDir, { allowFailure: true });
    }

    if (fs.existsSync(resolvedWt)) {
      fs.rmSync(resolvedWt, { recursive: true, force: true });
    }

    if (repoDir && (await isGitRepo(repoDir))) {
      await runGit(['worktree', 'prune'], repoDir, { allowFailure: true });
    }

    if (foundMeta?.metaFile && fs.existsSync(foundMeta.metaFile)) {
      fs.rmSync(foundMeta.metaFile, { force: true });
    } else if (metaJobId) {
      const metaPath = getMetaPath(metaJobId);
      if (fs.existsSync(metaPath)) {
        fs.rmSync(metaPath, { force: true });
      }
    }

    return { discarded: true, worktreePath: resolvedWt };
  }

  function updateWorktreeMeta(jobId, patch = {}) {
    if (!jobId) return null;
    const metaPath = getMetaPath(jobId);
    const current = readMetaByPath(metaPath) || { jobId };
    const next = {
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    if (next.logPath && !next.logUri) {
      next.logUri = toFileUri(next.logPath);
    }
    if (next.diffPath && !next.diffUri) {
      next.diffUri = toFileUri(next.diffPath);
    }
    writeAtomicJson(metaPath, next);
    return next;
  }

  function listPendingWorktrees() {
    const dir = stateStore.getWorktreesDir();
    if (!fs.existsSync(dir)) return [];

    const results = [];
    for (const entry of fs.readdirSync(dir)) {
      if (!entry.endsWith('.meta.json')) continue;
      const metaFile = path.join(dir, entry);
      const meta = readMetaByPath(metaFile);
      if (!meta || !meta.worktreePath) continue;
      if (!fs.existsSync(meta.worktreePath)) {
        // Stale metadata for already-removed worktree
        try {
          fs.rmSync(metaFile, { force: true });
        } catch {
          // Ignore
        }
        continue;
      }
      results.push({
        ...meta,
        logUri: meta.logUri || (meta.logPath ? toFileUri(meta.logPath) : null),
        diffUri: meta.diffUri || (meta.diffPath ? toFileUri(meta.diffPath) : null),
      });
    }

    results.sort((a, b) => {
      const ta = Date.parse(a.createdAt || 0) || 0;
      const tb = Date.parse(b.createdAt || 0) || 0;
      return tb - ta;
    });
    return results;
  }

  return {
    isGitRepo,
    createBaselineSnapshot,
    createIsolatedWorktree,
    getDiffSummary,
    mergeWorktree,
    discardWorktree,
    listPendingWorktrees,
    updateWorktreeMeta,
  };
}
