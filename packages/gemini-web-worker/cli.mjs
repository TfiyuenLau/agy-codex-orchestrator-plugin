#!/usr/bin/env node
import path from 'node:path';
import { isWslEnvironment, resolveBrowserLaunchPlan } from './browser-driver.mjs';
import { parseArgs } from 'node:util';
import { createWebSessionStore } from './session-store.mjs';
import { defaultDriver, resolveDataDir, startStdio } from './server.mjs';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { 'data-dir': { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
});
const dataDir = resolveDataDir(values['data-dir']);
const command = positionals[0];
if (values.help || !command) {
  console.log('Usage: gemini-web-worker login|status|sessions|mcp [--data-dir <path>] [--json (sessions/status)]');
} else if (command === 'mcp') {
  await startStdio(dataDir);
} else if (command === 'status') {
  const profileDir = path.join(dataDir, 'gemini-web', 'profile');
  const launchPlan = resolveBrowserLaunchPlan({ profileDir });
  const status = { platform: process.platform, wsl: isWslEnvironment(), profileDir, launchPlan };
  if (values.json) console.log(JSON.stringify(status, null, 2));
  else console.log(status);
} else if (command === 'login') {
  const login = await defaultDriver(dataDir).login();
  console.log(JSON.stringify(login));
  if (!login.ok) process.exitCode = 1;
} else if (command === 'sessions') {
  const sessions = createWebSessionStore(dataDir).listSessions();
  if (values.json) console.log(JSON.stringify(sessions, null, 2));
  else for (const session of sessions) console.log(session.title, session.url || '(pending)');
} else {
  console.error('Unknown command. Use --help for usage.');
  process.exitCode = 1;
}
