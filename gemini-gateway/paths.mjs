import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

function resolveDirectory(relative, entry) {
  const bundled = new URL(`./${relative}/`, import.meta.url);
  return fs.existsSync(new URL(entry, bundled)) ? bundled : new URL(`../${relative}/`, import.meta.url);
}

export const bridgeDirectory = resolveDirectory('bridge', 'server.mjs');
export const bridgeEntry = fileURLToPath(new URL('server.mjs', bridgeDirectory));
export const worktreeManagerModule = new URL('worktree-manager.mjs', bridgeDirectory);
export const coreDirectory = resolveDirectory('packages/core', 'index.mjs');
export const agyWorkerDirectory = resolveDirectory('packages/agy-worker', 'driver.mjs');
