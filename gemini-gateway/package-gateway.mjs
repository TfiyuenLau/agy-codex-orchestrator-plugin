import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectRuntimeFiles } from '../scripts/manage.mjs';

const source = fileURLToPath(new URL('./', import.meta.url));
const repo = path.dirname(path.resolve(source));
const output = path.join(repo, 'dist', 'gemini-gateway');
const runtimeFiles = collectRuntimeFiles(repo).filter((file) =>
  file.endsWith('.mjs') && (
    file.startsWith('bridge/') || file.startsWith('packages/core/') || file === 'packages/agy-worker/driver.mjs'
  ));
const gatewayFiles = (await fs.readdir(source)).filter((file) =>
  (file.endsWith('.mjs') && file !== 'package-gateway.mjs')
  || ['GEM_PROMPT.md', 'README.md', 'package.json', 'package-lock.json'].includes(file));

for (const [base, files] of [[source, gatewayFiles], [repo, runtimeFiles]]) {
  for (const file of files) {
    const dest = path.join(output, file);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(path.join(base, file), dest);
  }
}
const manifestPath = path.join(output, 'package.json');
const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
delete manifest.scripts.package;
delete manifest.scripts.test;
await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
process.stdout.write(`${output}\n`);
