import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { isWindows } from '../platform.mjs';
import { createStateStore } from '../state-store.mjs';
import { createWorktreeManager } from '../worktree-manager.mjs';

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
}

describe('worktree-manager.mjs (real git lifecycle)', () => {
  let rootTmp;
  let repoDir;
  let nonGitDir;
  let dataDir;
  let store;
  let wtManager;

  before(() => {
    rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-wt-test-'));
    repoDir = path.join(rootTmp, 'repo');
    nonGitDir = path.join(rootTmp, 'plain-dir');
    dataDir = path.join(rootTmp, 'plugin-data');

    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(nonGitDir, { recursive: true });
    fs.writeFileSync(path.join(nonGitDir, 'notes.txt'), 'original plain content\n', 'utf8');

    // Initialize real git repo with initial commit
    git(['init'], repoDir);
    git(['config', 'user.name', 'Test User'], repoDir);
    git(['config', 'user.email', 'test@example.com'], repoDir);
    git(['config', 'core.autocrlf', 'false'], repoDir);

    fs.writeFileSync(path.join(repoDir, '.gitignore'), 'node_modules/\n.venv/\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'app.js'), 'line1\nline2\nline3\nline4\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'keep.txt'), 'unchanged\n', 'utf8');
    git(['add', '.'], repoDir);
    git(['commit', '-m', 'initial commit'], repoDir);

    // Create node_modules & Python .venv to verify reuse without reinstalling
    fs.mkdirSync(path.join(repoDir, 'node_modules', 'demo-dep'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'node_modules', 'demo-dep', 'index.js'), 'module.exports = 123;\n', 'utf8');
    const venvBinDir = path.join(repoDir, '.venv', isWindows ? 'Scripts' : 'bin');
    fs.mkdirSync(venvBinDir, { recursive: true });
    fs.writeFileSync(path.join(venvBinDir, 'marker'), 'venv-ok', 'utf8');

    // Introduce a dirty uncommitted tracked change in main repo
    fs.writeFileSync(path.join(repoDir, 'app.js'), 'line1-dirty\nline2\nline3\nline4\n', 'utf8');

    store = createStateStore(dataDir);
    wtManager = createWorktreeManager(store);
  });

  after(() => {
    fs.rmSync(rootTmp, { recursive: true, force: true });
  });

  it('detects git vs non-git repositories accurately', async () => {
    assert.equal(await wtManager.isGitRepo(repoDir), true);
    assert.equal(await wtManager.isGitRepo(nonGitDir), false);
    assert.equal(await wtManager.isGitRepo(path.join(rootTmp, 'missing')), false);
  });

  it('createBaselineSnapshot uses non-mutating git stash create and backs up non-git targetFiles', async () => {
    const beforeContent = fs.readFileSync(path.join(repoDir, 'app.js'), 'utf8');
    const stashBefore = git(['stash', 'list'], repoDir);

    const snap = await wtManager.createBaselineSnapshot(repoDir, ['app.js'], 'snap-1');
    assert.equal(snap.type, 'git_stash');
    assert.equal(snap.clean, false);
    assert.match(snap.ref, /^[0-9a-f]{40}$/i);

    // Working tree and stash list must remain completely untouched
    assert.equal(fs.readFileSync(path.join(repoDir, 'app.js'), 'utf8'), beforeContent);
    assert.equal(git(['stash', 'list'], repoDir), stashBefore);

    // Non-git backup
    const nonGitSnap = await wtManager.createBaselineSnapshot(nonGitDir, ['notes.txt'], 'snap-plain');
    assert.equal(nonGitSnap.type, 'file_backup');
    assert.deepEqual(nonGitSnap.files, ['notes.txt']);
    assert.equal(
      fs.readFileSync(path.join(nonGitSnap.backupDir, 'notes.txt'), 'utf8'),
      'original plain content\n',
    );
  });

  it('diffs explicit files and scanned directories against a non-git baseline', async () => {
    const workspace = path.join(nonGitDir, 'diff-workspace');
    const docs = path.join(workspace, 'docs');
    fs.mkdirSync(docs, { recursive: true });
    fs.mkdirSync(path.join(docs, 'node_modules'));
    fs.mkdirSync(path.join(docs, '.git'));
    const unchangedLines = 'keep\n'.repeat(1100);
    fs.writeFileSync(path.join(workspace, 'edit.txt'), `old first\n${unchangedLines}old last\n`);
    fs.writeFileSync(path.join(docs, 'remove.txt'), 'removed line\n');
    fs.writeFileSync(path.join(docs, 'keep.txt'), 'unchanged\n');

    const baseline = await wtManager.createBaselineSnapshot(
      workspace, ['edit.txt', 'new.txt', 'docs'], 'snap-plain-diff',
    );
    assert.deepEqual(baseline.baselineFiles['new.txt'], { existed: false, sha256: null, backupPath: null });
    assert.match(baseline.baselineFiles['docs/remove.txt'].sha256, /^[0-9a-f]{64}$/);
    assert.deepEqual((await wtManager.getDiffSummary(workspace, null, baseline)).filesChanged, []);

    fs.writeFileSync(path.join(workspace, 'edit.txt'), `new first\n${unchangedLines}new last\n`);
    fs.writeFileSync(path.join(workspace, 'new.txt'), '');
    fs.mkdirSync(path.join(docs, 'nested'));
    fs.writeFileSync(path.join(docs, 'nested', 'added.txt'), 'added line\n');
    fs.unlinkSync(path.join(docs, 'remove.txt'));
    fs.writeFileSync(path.join(docs, 'node_modules', 'ignored.txt'), 'ignored\n');
    fs.writeFileSync(path.join(docs, '.git', 'ignored.txt'), 'ignored\n');
    fs.writeFileSync(path.join(workspace, 'outside.txt'), 'outside the targets\n');

    const summary = await wtManager.getDiffSummary(workspace, null, baseline);
    assert.deepEqual(summary.filesChanged, ['docs/nested/added.txt', 'docs/remove.txt', 'edit.txt', 'new.txt']);
    assert.equal(summary.insertions, 3);
    assert.equal(summary.deletions, 3);
    assert.match(summary.diffStat, /edit\.txt \| \+2 -2/);
    assert.match(summary.fullDiff, /^\+added line$/m);
    assert.match(summary.fullDiff, /^-removed line$/m);
    assert.match(summary.fullDiff, /^ keep$/m);
    assert.deepEqual((await wtManager.getDiffSummary(workspace)).filesChanged, []);
  });

  it('creates isolated worktree carrying dirty baseline + node_modules link, diffs untracked files, and cleanly merges back', async () => {
    const wt = await wtManager.createIsolatedWorktree(repoDir, 'job-clean-merge');
    assert.equal(wt.baselineDirty, true);
    assert.ok(fs.existsSync(wt.worktreePath));
    assert.ok(wt.linkedPaths.includes('node_modules'));
    assert.ok(wt.extraPath && wt.extraPath.includes('.venv'));

    // Verify dirty baseline was carried over into worktree
    assert.equal(
      fs.readFileSync(path.join(wt.worktreePath, 'app.js'), 'utf8'),
      'line1-dirty\nline2\nline3\nline4\n',
    );

    // Verify node_modules junction/symlink works
    assert.equal(
      fs.readFileSync(path.join(wt.worktreePath, 'node_modules', 'demo-dep', 'index.js'), 'utf8'),
      'module.exports = 123;\n',
    );

    // Pending worktrees list includes it
    const pendingBefore = wtManager.listPendingWorktrees();
    assert.equal(pendingBefore.some((p) => p.jobId === 'job-clean-merge'), true);

    // Simulate Codex editing tracked file AND adding a brand new untracked file
    fs.writeFileSync(path.join(wt.worktreePath, 'app.js'), 'line1-dirty\nline2\nline3\nline4-from-codex\n', 'utf8');
    fs.mkdirSync(path.join(wt.worktreePath, 'src'), { recursive: true });
    fs.writeFileSync(path.join(wt.worktreePath, 'src', 'new-feature.js'), 'export const feature = true;\n', 'utf8');

    // Verify getDiffSummary catches BOTH tracked edits and new untracked files (and ignores node_modules)
    const summary = await wtManager.getDiffSummary(repoDir, wt.worktreePath);
    assert.ok(summary.filesChanged.includes('app.js'));
    assert.ok(summary.filesChanged.includes('src/new-feature.js'));
    assert.equal(summary.filesChanged.some((f) => f.includes('node_modules')), false);
    assert.ok(summary.insertions >= 2);
    assert.ok(summary.fullDiff.includes('line4-from-codex'));
    assert.ok(summary.fullDiff.includes('export const feature = true;'));

    // Merge back into main repo
    const mergeRes = await wtManager.mergeWorktree(repoDir, wt.worktreePath, 'job-clean-merge');
    assert.equal(mergeRes.merged, true);
    assert.equal(mergeRes.conflict, false);

    // Main repo now has BOTH the original dirty edit + Codex edit + brand new file
    assert.equal(
      fs.readFileSync(path.join(repoDir, 'app.js'), 'utf8'),
      'line1-dirty\nline2\nline3\nline4-from-codex\n',
    );
    assert.equal(
      fs.readFileSync(path.join(repoDir, 'src', 'new-feature.js'), 'utf8'),
      'export const feature = true;\n',
    );

    // Worktree cleaned up, and original repo node_modules completely intact!
    assert.equal(fs.existsSync(wt.worktreePath), false);
    assert.equal(
      fs.readFileSync(path.join(repoDir, 'node_modules', 'demo-dep', 'index.js'), 'utf8'),
      'module.exports = 123;\n',
    );
    assert.equal(wtManager.listPendingWorktrees().some((p) => p.jobId === 'job-clean-merge'), false);
  });

  it('preserves worktree without corrupting main repo on merge conflict, and discardWorktree cleans it up', async () => {
    const wt = await wtManager.createIsolatedWorktree(repoDir, 'job-conflict');

    // Edit same line divergently in BOTH worktree and main repo
    fs.writeFileSync(path.join(wt.worktreePath, 'keep.txt'), 'worktree-version-A\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'keep.txt'), 'main-repo-version-B\n', 'utf8');

    const conflictRes = await wtManager.mergeWorktree(repoDir, wt.worktreePath, 'job-conflict');
    assert.equal(conflictRes.merged, false);
    assert.equal(conflictRes.conflict, true);
    assert.equal(conflictRes.worktreePath, wt.worktreePath);
    assert.ok(conflictRes.error && conflictRes.error.length > 0);

    // Main repo must NOT be corrupted with conflict markers; exact pre-merge content preserved
    assert.equal(fs.readFileSync(path.join(repoDir, 'keep.txt'), 'utf8'), 'main-repo-version-B\n');

    // Worktree MUST be preserved on disk for recovery
    assert.equal(fs.existsSync(wt.worktreePath), true);
    assert.equal(fs.readFileSync(path.join(wt.worktreePath, 'keep.txt'), 'utf8'), 'worktree-version-A\n');

    // Now discardWorktree removes it cleanly without touching main repo node_modules
    const discardRes = await wtManager.discardWorktree(repoDir, wt.worktreePath, 'job-conflict');
    assert.equal(discardRes.discarded, true);
    assert.equal(fs.existsSync(wt.worktreePath), false);
    assert.equal(wtManager.listPendingWorktrees().some((p) => p.jobId === 'job-conflict'), false);
    assert.equal(
      fs.readFileSync(path.join(repoDir, 'node_modules', 'demo-dep', 'index.js'), 'utf8'),
      'module.exports = 123;\n',
    );
  });
});
