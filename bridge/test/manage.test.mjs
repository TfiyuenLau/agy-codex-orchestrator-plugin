import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  installPlugin,
  updatePlugin,
  uninstallPlugin,
  getPluginStatus,
  validateWithAgy,
  collectRuntimeFiles,
  computeLockHash,
  META_FILENAME,
} from '../../scripts/manage.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const MANAGE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'manage.mjs');
const skipPackageInstall = process.env.CODEX_TEST_OFFLINE === '1' && 'Requires installing packages';

function runManageCli(args, envOverrides = {}) {
  const res = spawnSync(process.execPath, [MANAGE_SCRIPT, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...envOverrides },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 180000,
  });
  let parsed = null;
  try {
    parsed = JSON.parse((res.stdout || '').trim());
  } catch {
    parsed = null;
  }
  return { exitCode: res.status ?? 1, stdout: res.stdout || '', stderr: res.stderr || '', parsed };
}

describe('scripts/manage.mjs (plugin lifecycle manager)', () => {
  let tmpRoot;

  before(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-manage-test-'));
  });

  after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('stages the pnpm files and prefers the lockfile for dependency caching', () => {
    const root = path.join(tmpRoot, 'pnpm-source');
    const bridge = path.join(root, 'bridge');
    fs.mkdirSync(bridge, { recursive: true });
    const manifest = path.join(bridge, 'package.json');
    fs.writeFileSync(manifest, '{}');
    const fallback = computeLockHash(root);
    fs.writeFileSync(path.join(bridge, 'pnpm-workspace.yaml'), 'packages: []');
    const lock = path.join(bridge, 'pnpm-lock.yaml');
    fs.writeFileSync(lock, 'lockfileVersion: "9.0"');
    assert.deepEqual(collectRuntimeFiles(root), [
      'bridge/package.json', 'bridge/pnpm-lock.yaml', 'bridge/pnpm-workspace.yaml',
    ]);
    const hash = computeLockHash(root);
    assert.notEqual(hash, fallback);
    fs.writeFileSync(manifest, '{"private":true}');
    assert.equal(computeLockHash(root), hash);
    fs.appendFileSync(lock, '\nimporters: {}');
    assert.notEqual(computeLockHash(root), hash);
  });

  it('install --mode=copy stages only runtime files, installs prod node_modules, writes .install-meta.json, and validates with agy', { skip: skipPackageInstall }, () => {
    const targetDir = path.join(tmpRoot, 'copy-install', 'codex-orchestrator');
    const pluginsJson = path.join(tmpRoot, 'copy-install', 'plugins.json');

    const res = runManageCli([
      'install',
      '--mode=copy',
      `--target=${targetDir}`,
      `--plugins-json=${pluginsJson}`,
      '--skip-build',
      '--no-refresh',
      '--json',
    ]);

    assert.equal(res.exitCode, 0, `install failed: ${res.stderr || res.stdout}`);
    assert.equal(res.parsed?.ok, true);
    assert.equal(res.parsed?.mode, 'copy');
    assert.equal(res.parsed?.depsInstalled, true);

    // Required runtime files present
    for (const rel of [
      'plugin.json',
      'assets/logo.svg',
      'mcp_config.json',
      'hooks.json',
      'skills/agy-orch/SKILL.md',
      'packages/gemini-web-worker/server.mjs',
      'agents/repo-researcher.md',
      'agents/frontend-ui.md',
      'bridge/server.mjs',
      'bridge/platform.mjs',
      'bridge/driver/interface.mjs',
      'bridge/hooks/session-gate.mjs',
      'bridge/ui/dist/console.html',
      'packages/cli/index.mjs',
      'packages/gemini-web-worker/cli.mjs',
      META_FILENAME,
    ]) {
      assert.equal(
        fs.existsSync(path.join(targetDir, ...rel.split('/'))),
        true,
        `Expected staged runtime file: ${rel}`,
      );
    }

    // Excluded dev/non-runtime files MUST NOT be copied
    for (const excluded of ['docs', 'scripts', 'bridge/test', 'bridge/ui/src']) {
      assert.equal(
        fs.existsSync(path.join(targetDir, ...excluded.split('/'))),
        false,
        `Excluded dev path must NOT be copied: ${excluded}`,
      );
    }

    // Production node_modules installed (and dev-only esbuild omitted)
    assert.equal(fs.existsSync(path.join(targetDir, 'bridge', 'node_modules', '@modelcontextprotocol', 'sdk')), true);
    assert.equal(fs.existsSync(path.join(targetDir, 'bridge', 'node_modules', 'esbuild')), false);

    // .install-meta.json valid
    const meta = JSON.parse(fs.readFileSync(path.join(targetDir, META_FILENAME), 'utf8'));
    assert.equal(meta.schemaVersion, 1);
    assert.equal(meta.name, 'codex-orchestrator');
    assert.equal(meta.mode, 'copy');
    assert.ok(meta.lockHash && meta.lockHash.length === 64);
    assert.ok(meta.sourceFingerprint && meta.sourceFingerprint.length === 64);

    // Staged copy passes agy plugin validate --strict (when agy CLI is installed)
    if (res.parsed?.agyValidation?.available) {
      assert.equal(res.parsed.agyValidation.ok, true);
      assert.deepEqual(res.parsed.agyValidation.findings, []);
    }

    // status --json reports installed & up-to-date
    const st = runManageCli([
      'status',
      `--target=${targetDir}`,
      `--plugins-json=${pluginsJson}`,
      '--json',
    ]);
    assert.equal(st.exitCode, 0);
    assert.equal(st.parsed?.installed, true);
    assert.equal(st.parsed?.mode, 'copy');
    assert.equal(st.parsed?.version, meta.version);
    assert.equal(st.parsed?.updateAvailable, false);
    assert.equal(st.parsed?.depsUpToDate, true);
  });

  it('stages the unified CLI and installs and removes both global shims without reinstalling dependencies', async () => {
    const targetDir = path.join(tmpRoot, 'shim install');
    const binDir = path.join(tmpRoot, 'test-bin');
    const pluginsJsonPath = path.join(tmpRoot, 'shim-plugins.json');
    const dataDir = path.join(tmpRoot, 'shim-data');
    const options = { sourceDir: REPO_ROOT, targetDir, binDir, pluginsJsonPath, dataDirs: [dataDir], noRefresh: true };
    fs.mkdirSync(path.join(targetDir, 'bridge', 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(targetDir, META_FILENAME), JSON.stringify({ lockHash: computeLockHash(REPO_ROOT) }));

    const result = await installPlugin({ ...options, skipBuild: true, skipValidate: true });
    assert.equal(result.depsSkipped, true);
    assert.equal(result.cliShim.installed, true);
    assert.equal(result.cliShim.command, 'agy-orch');
    assert.deepEqual(result.cliShim.commands, ['agy-orch', 'codex-orch']);
    const isWindows = process.platform === 'win32';
    assert.equal(result.cliShim.paths.length, isWindows ? 4 : 2);
    for (const shim of result.cliShim.paths) {
      assert.match(fs.readFileSync(shim, 'utf8'), /shim install[\\/]packages[\\/]cli[\\/]index\.mjs/);
    }
    for (const name of result.cliShim.commands) {
      const executable = isWindows ? process.env.ComSpec || 'cmd.exe' : path.join(binDir, name);
      const args = isWindows ? ['/d', '/c', `${name}.cmd`, '--help'] : ['--help'];
      const help = spawnSync(executable, args, { cwd: binDir, encoding: 'utf8', windowsHide: true, timeout: 10_000 });
      assert.equal(help.status, 0, help.stderr || help.error?.message);
      assert.match(help.stdout, /Usage: agy-orch/);
    }

    const entry = path.join(targetDir, 'packages', 'cli', 'index.mjs');
    const run = (...args) => spawnSync(process.execPath, [entry, ...args], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
    const config = run('config', '--get', '--json', '--data-dir', dataDir);
    assert.equal(config.status, 0, config.stderr);
    assert.equal(JSON.parse(config.stdout).plugin.routingProfile, 'balanced');
    const plugin = run('plugin', 'status', '--json', `--target=${targetDir}`, `--plugins-json=${pluginsJsonPath}`);
    assert.equal(plugin.status, 0, plugin.stderr);
    assert.equal(JSON.parse(plugin.stdout).installed, true);
    const web = run('web', '--help');
    assert.equal(web.status, 0, web.stderr);
    assert.match(web.stdout, /Usage: gemini-web-worker/);

    const removed = await uninstallPlugin(options);
    assert.deepEqual(removed.cliShim.paths, result.cliShim.paths);
    assert.ok(result.cliShim.paths.every((shim) => !fs.existsSync(shim)));
  });

  it('fast incremental update syncs modified runtime file, prunes stale files, and skips pnpm install when lockHash matches', { skip: skipPackageInstall }, async () => {
    // Create a lightweight cloned source repo in tmp so we can mutate a runtime file safely
    const mockSource = path.join(tmpRoot, 'mock-source');
    const targetDir = path.join(tmpRoot, 'update-target', 'codex-orchestrator');
    const pluginsJson = path.join(tmpRoot, 'update-target', 'plugins.json');

    // Stage once from real repo into mockSource (plus UI src not needed when skipBuild=true)
    const seed = await installPlugin({
      sourceDir: REPO_ROOT,
      targetDir: mockSource,
      pluginsJsonPath: pluginsJson,
      mode: 'copy',
      skipBuild: true,
      skipValidate: true,
      noRefresh: true,
    });
    assert.equal(seed.ok, true);
    // Remove .install-meta.json from mockSource so it acts purely as a source repo
    fs.rmSync(path.join(mockSource, META_FILENAME), { force: true });

    // Copy installed target from mockSource
    const initial = await installPlugin({
      sourceDir: mockSource,
      targetDir,
      pluginsJsonPath: pluginsJson,
      mode: 'copy',
      skipBuild: true,
      skipValidate: true,
      noRefresh: true,
    });
    assert.equal(initial.ok, true);
    assert.equal(initial.depsInstalled, true);

    // Mutate a runtime file in mockSource WITHOUT touching bridge/pnpm-lock.yaml
    const readmeSrc = path.join(mockSource, 'README.md');
    const originalReadme = fs.readFileSync(readmeSrc, 'utf8');
    fs.writeFileSync(readmeSrc, `${originalReadme}\n<!-- incremental-update-marker -->\n`, 'utf8');

    // Plant a stale file inside targetDir to verify pruning
    const staleFile = path.join(targetDir, 'bridge', 'stale-legacy.mjs');
    fs.writeFileSync(staleFile, 'export const obsolete = true;\n', 'utf8');

    // Status should detect updateAvailable: true
    const beforeStatus = getPluginStatus({
      sourceDir: mockSource,
      targetDir,
      pluginsJsonPath: pluginsJson,
    });
    assert.equal(beforeStatus.installed, true);
    assert.equal(beforeStatus.updateAvailable, true);

    // Incremental update must skip pnpm install, sync README.md, and prune stale-legacy.mjs
    const t0 = Date.now();
    const upd = await updatePlugin({
      sourceDir: mockSource,
      targetDir,
      pluginsJsonPath: pluginsJson,
      skipBuild: true,
      skipValidate: true,
      noRefresh: true,
    });
    const elapsedMs = Date.now() - t0;

    assert.equal(upd.ok, true);
    assert.equal(upd.action, 'update');
    assert.equal(upd.depsSkipped, true, 'Expected pnpm install to be skipped when lockHash is unchanged');
    assert.equal(upd.depsInstalled, false);
    assert.ok(upd.prunedFiles.includes('bridge/stale-legacy.mjs'), 'Expected stale file to be pruned');
    assert.equal(fs.existsSync(staleFile), false);
    assert.ok(
      fs.readFileSync(path.join(targetDir, 'README.md'), 'utf8').includes('incremental-update-marker'),
      'Expected modified README.md to be synced',
    );
    assert.ok(elapsedMs < 5000, `Expected fast incremental update (<5s), took ${elapsedMs}ms`);

    const afterStatus = getPluginStatus({
      sourceDir: mockSource,
      targetDir,
      pluginsJsonPath: pluginsJson,
    });
    assert.equal(afterStatus.updateAvailable, false);
  });

  it('uninstall preserves plugin data by default and removes data only with --purge-data', async () => {
    const targetDir = path.join(tmpRoot, 'uninstall-test', 'codex-orchestrator');
    const pluginsJson = path.join(tmpRoot, 'uninstall-test', 'plugins.json');
    const fakeDataDir = path.join(tmpRoot, 'uninstall-test', 'plugin-data');

    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'plugin.json'), JSON.stringify({ name: 'codex-orchestrator', version: '1.0.0' }));
    fs.mkdirSync(fakeDataDir, { recursive: true });
    fs.writeFileSync(path.join(fakeDataDir, 'config.json'), JSON.stringify({ selectedModel: 'gpt-6.2-sol' }));

    // 1. Default uninstall preserves plugin data
    const un1 = await uninstallPlugin({
      sourceDir: REPO_ROOT,
      targetDir,
      pluginsJsonPath: pluginsJson,
      dataDirs: [fakeDataDir],
      purgeData: false,
      noRefresh: true,
    });
    assert.equal(un1.ok, true);
    assert.equal(un1.removedCopyDir, true);
    assert.equal(fs.existsSync(targetDir), false);
    assert.equal(fs.existsSync(path.join(fakeDataDir, 'config.json')), true, 'Plugin data must be preserved by default');
    assert.deepEqual(un1.preservedDataDirs, [fakeDataDir]);
    assert.deepEqual(un1.purgedDataDirs, []);

    // 2. Uninstall with --purge-data removes both installed dir and data dir
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'plugin.json'), JSON.stringify({ name: 'codex-orchestrator', version: '1.0.0' }));

    const un2 = runManageCli([
      'uninstall',
      `--target=${targetDir}`,
      `--plugins-json=${pluginsJson}`,
      `--data-dir=${fakeDataDir}`,
      '--purge-data',
      '--yes',
      '--no-refresh',
      '--json',
    ]);
    assert.equal(un2.exitCode, 0);
    assert.equal(un2.parsed?.ok, true);
    assert.equal(fs.existsSync(targetDir), false);
    assert.equal(fs.existsSync(fakeDataDir), false, '--purge-data must remove simulated data directory');
  });

  it('--mode=dev-link preserves unrelated plugins.json entries and uninstall removes ONLY our entry', {
    skip: !fs.existsSync(path.join(REPO_ROOT, 'bridge', 'node_modules')) && skipPackageInstall,
  }, () => {
    const targetDir = path.join(tmpRoot, 'devlink-test', 'codex-orchestrator');
    const pluginsJson = path.join(tmpRoot, 'devlink-test', 'plugins.json');

    // Pre-populate unrelated plugin entry + inherits flag, plus a conflicting copy dir
    fs.mkdirSync(path.dirname(pluginsJson), { recursive: true });
    fs.writeFileSync(
      pluginsJson,
      JSON.stringify(
        {
          inherits: true,
          entries: [
            { path: '/some/other/plugins', include_only: ['unrelated-plugin'] },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'plugin.json'), '{"name":"codex-orchestrator"}');

    const inst = runManageCli([
      'install',
      '--mode=dev-link',
      `--target=${targetDir}`,
      `--plugins-json=${pluginsJson}`,
      '--skip-build',
      '--no-refresh',
      '--json',
    ]);
    assert.equal(inst.exitCode, 0, `dev-link install failed: ${inst.stderr || inst.stdout}`);
    assert.equal(inst.parsed?.ok, true);
    assert.equal(inst.parsed?.mode, 'dev-link');
    assert.equal(inst.parsed?.removedConflictingCopy, true);
    assert.equal(fs.existsSync(targetDir), false, 'Conflicting copy dir must be removed when switching to dev-link');

    const cfgAfterInstall = JSON.parse(fs.readFileSync(pluginsJson, 'utf8'));
    assert.equal(cfgAfterInstall.inherits, true);
    assert.equal(cfgAfterInstall.entries.length, 2);
    assert.deepEqual(cfgAfterInstall.entries[0], {
      path: '/some/other/plugins',
      include_only: ['unrelated-plugin'],
    });
    assert.deepEqual(cfgAfterInstall.entries[1].include_only, [path.basename(REPO_ROOT)]);

    // Status should report mode === 'dev-link'
    const st = runManageCli([
      'status',
      `--target=${targetDir}`,
      `--plugins-json=${pluginsJson}`,
      '--json',
    ]);
    assert.equal(st.exitCode, 0);
    assert.equal(st.parsed?.installed, true);
    assert.equal(st.parsed?.mode, 'dev-link');

    // Uninstall removes ONLY our entry and preserves the unrelated entry + inherits
    const un = runManageCli([
      'uninstall',
      `--target=${targetDir}`,
      `--plugins-json=${pluginsJson}`,
      '--yes',
      '--no-refresh',
      '--json',
    ]);
    assert.equal(un.exitCode, 0);
    assert.equal(un.parsed?.removedDevLink, true);

    const cfgAfterUninstall = JSON.parse(fs.readFileSync(pluginsJson, 'utf8'));
    assert.equal(cfgAfterUninstall.inherits, true);
    assert.deepEqual(cfgAfterUninstall.entries, [
      { path: '/some/other/plugins', include_only: ['unrelated-plugin'] },
    ]);
  });

  it('passes real `agy plugin validate --strict --json` with 0 findings on the repository root', (t) => {
    const validation = validateWithAgy(REPO_ROOT);
    if (!validation.available) {
      t.skip('agy CLI not found on PATH');
      return;
    }
    assert.equal(validation.ok, true, `agy plugin validate failed: ${JSON.stringify(validation)}`);
    assert.deepEqual(validation.findings, []);
  });
});
