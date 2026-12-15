import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:net';
import { once } from 'node:events';

import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

const require = createRequire(new URL('../../bridge/package.json', import.meta.url));
const home = 'https://gemini.google.com/app';

export function rankGeminiWebModelOption(label, { disabled = false } = {}) {
  if (disabled || /upgrade|subscribe|get\s+ultra|unlock|locked/i.test(label)) return -1;
  const version = Math.min(19, Number(label.match(/\b\d+(?:\.\d+)?\b/)?.[0] ?? 0));
  if (/ultra|carbon|deep\s*think/i.test(label)) return 300 + version;
  if (/neon|\bpro\b|thinking/i.test(label)) {
    return 200 + version + (/neon/i.test(label) ? 20 : 0) + (/high\s+thinking/i.test(label) ? 30 : 0);
  }
  if (/flash|hydrogen|fast/i.test(label)) return 100 + version;
  return 10;
}

async function selectBestModel(page, requestedModel, options) {
  const request = requestedModel?.trim().toLowerCase();
  const explicit = request && !['auto', 'best'].includes(request);
  const picker = page.locator('button[data-test-id*="bard-mode"], [data-test-id="bard-mode-menu-button"], button[aria-label*="model" i]').filter({ visible: true }).first();
  try {
    await picker.click(options);
    const items = page.locator('[role="menuitem"], [role="option"], button.mat-mdc-menu-item').filter({ visible: true });
    await items.first().waitFor(options);
    const choices = await items.evaluateAll(nodes => nodes.map(node => ({
      label: (node.innerText || node.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' '),
      disabled: node.matches(':disabled, [disabled], [aria-disabled="true"], .mat-mdc-menu-item-disabled') ||
        !!node.querySelector('[data-icon-name="lock"], [aria-label*="locked" i]'),
    })));
    let best = -1;
    let score = -1;
    for (const [index, choice] of choices.entries()) {
      const label = choice.label.toLowerCase();
      let rank = rankGeminiWebModelOption(label, choice);
      if (!label || rank < 0) continue;
      if (explicit) rank = label === request ? 2 : label.includes(request) ? 1 : -1;
      if (rank > score) {
        best = index;
        score = rank;
      }
    }
    if (best < 0) throw new Error('No available matching model');
    await items.nth(best).click(options);
    return choices[best].label;
  } catch (error) {
    await page.keyboard.press('Escape').catch(() => {});
    if (explicit) throw new Error('Requested Gemini model unavailable: ' + requestedModel, { cause: error });
    return null;
  }
}

async function ensureWebSearchEnabled(page, webSearch, options) {
  if (webSearch === false) return;
  try {
    const off = page.locator(':is([aria-pressed="false"], [aria-checked="false"]):visible');
    const name = /\b(search|web)\b/i;
    const toggle = off.and(page.getByRole('button', { name }).or(page.getByRole('switch', { name }))
      .or(page.getByRole('checkbox', { name }))).first();
    if (await toggle.isVisible()) await toggle.click(options);
  } catch { /* Google Search grounding is normally automatic. */ }
}

function linuxVersion() {
  try { return fs.readFileSync('/proc/version', 'utf8'); } catch { return ''; }
}

export function isWslEnvironment({ platform = process.platform, env = process.env, procVersion } = {}) {
  return platform === 'linux' && Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP ||
    /microsoft|wsl/i.test(procVersion ?? linuxVersion()));
}

const linuxBrowsers = ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium',
  '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'];
const windowsBrowsers = [
  '/mnt/c/Program Files/Google/Chrome/Application/chrome.exe',
  '/mnt/c/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/mnt/c/Program Files/Microsoft/Edge/Application/msedge.exe',
];

export function resolveBrowserLaunchPlan({ profileDir, channelPreference = ['chrome', 'msedge'],
  env = process.env, platform = process.platform, procVersion, existsSync = fs.existsSync,
  wslPathToWin = dir => execFileSync('wslpath', ['-w', dir], { encoding: 'utf8' }).trim() }) {
  if (env.GEMINI_WEB_CDP_URL) return { mode: 'cdp-attach', cdpUrl: env.GEMINI_WEB_CDP_URL };
  const custom = env.GEMINI_WEB_CHROME_PATH;
  if (isWslEnvironment({ platform, env, procVersion })) {
    if (env.DISPLAY || env.WAYLAND_DISPLAY) {
      const executablePath = [custom, ...linuxBrowsers].find(file => file && !/\.exe$/i.test(file) && existsSync(file));
      if (executablePath) return { mode: 'persistent', executablePath, profileDir, wsl: true };
    }
    const executablePath = [custom, ...windowsBrowsers].find(file => file && /\.exe$/i.test(file) && existsSync(file));
    if (executablePath) {
      try {
        const windowsProfileDir = wslPathToWin(profileDir);
        if (!windowsProfileDir) throw new Error('Empty Windows path');
        return { mode: 'wsl-win-cdp', executablePath, windowsProfileDir, profileDir, wsl: true };
      } catch (error) {
        return { mode: 'unavailable', wsl: true, reason: 'Check wslpath and --data-dir: ' + error.message };
      }
    }
    return { mode: 'unavailable', wsl: true,
      reason: 'Install Chrome or Edge on Windows or under WSLg, or set GEMINI_WEB_CHROME_PATH or GEMINI_WEB_CDP_URL.' };
  }
  if (custom) return { mode: 'persistent', profileDir, executablePath: custom };
  return { mode: 'persistent', profileDir, channels: channelPreference,
    fallbackPaths: platform === 'linux' ? linuxBrowsers.filter(file => existsSync(file)) : [] };
}

async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function waitForCdp(child, endpoint) {
  let failure;
  child.on('error', error => { failure = error; });
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (failure) throw failure;
    if (child.exitCode !== null || child.signalCode) throw new Error('Windows browser exited before CDP was ready');
    try {
      const response = await fetch(endpoint + '/json/version', {
        signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
      });
      if (response.ok && (await response.json()).webSocketDebuggerUrl) return;
    } catch { /* Browser is still starting. */ }
    await delay(150);
  }
  throw new Error('Windows browser CDP timed out. Check WSL localhost connectivity or set GEMINI_WEB_CDP_URL.');
}

async function pauseReason(page) {
  if (/\/sorry\//.test(page.url()) ||
      await page.locator('iframe[src*="recaptcha"]:visible, #captcha-form:visible, .g-recaptcha:visible').count() ||
      await page.getByText(/unusual traffic|verify you are human|i.m not a robot/i).first().isVisible()) {
    return { status: 'captcha_required', message: 'Complete the browser challenge manually before retrying.' };
  }
  if (new URL(page.url()).hostname === 'accounts.google.com' ||
      await page.getByRole('button', { name: /^sign in$/i }).first().isVisible() ||
      await page.getByRole('link', { name: /^sign in$/i }).first().isVisible()) {
    return { status: 'login_required', message: 'Run gemini_web_login and sign in before retrying.' };
  }
}

async function renameChat(page, url, title) {
  try {
    const pathname = new URL(url).pathname;
    if (!/^\/app\/[\w-]+$/.test(pathname)) return false;
    const row = page.locator('a[href$="' + pathname + '"]').first();
    const options = { timeout: 1500 };
    await row.hover(options);
    await row.locator('..').getByRole('button', { name: /options|more|menu/i }).first().click(options);
    await page.getByText(/^rename$/i).first().click(options);
    const input = page.locator('[role=dialog] input, mat-dialog-container input').first();
    await input.fill(title, options);
    await input.press('Enter', options);
    await page.locator('a[href$="' + pathname + '"]').filter({ hasText: title }).first().waitFor(options);
    return true;
  } catch { return false; }
}

export function createGeminiWebDriver({ profileDir, channelPreference = ['chrome', 'msedge'] }) {
  async function withPage(headless, timeoutMs, action) {
    const plan = resolveBrowserLaunchPlan({ profileDir, channelPreference });
    if (plan.mode === 'unavailable') throw new Error(plan.reason);
    const { chromium } = require('playwright-core');
    let context, browser, child, page;
    try {
      if (plan.mode === 'persistent') {
        const candidates = plan.executablePath ? [{ executablePath: plan.executablePath }] : [
          ...plan.channels.map(channel => ({ channel })),
          ...plan.fallbackPaths.map(executablePath => ({ executablePath })),
        ];
        const errors = [];
        for (const candidate of candidates) {
          try {
            context = await chromium.launchPersistentContext(profileDir, { ...candidate, headless });
            break;
          } catch (error) { errors.push(error); }
        }
        if (!context) throw new AggregateError(errors, 'Cannot launch Chrome or Edge with the Gemini profile');
        page = context.pages()[0] ?? await context.newPage();
      } else {
        let endpoint = plan.cdpUrl;
        if (plan.mode === 'wsl-win-cdp') {
          const port = await freePort();
          endpoint = 'http://127.0.0.1:' + port;
          child = spawn(plan.executablePath, [
            '--user-data-dir=' + plan.windowsProfileDir, '--remote-debugging-port=' + port,
            '--no-first-run', '--no-default-browser-check', ...(headless ? ['--headless=new'] : []),
          ], { stdio: 'ignore' });
          await waitForCdp(child, endpoint);
        }
        browser = await chromium.connectOverCDP(endpoint);
        context = browser.contexts()[0] ?? await browser.newContext();
        page = await context.newPage();
      }
      const end = Date.now() + timeoutMs;
      const input = page.locator('rich-textarea [contenteditable=true]:visible, [contenteditable=true][role=textbox]:visible, textarea:visible').first();
      return await action(page, input, end);
    } catch (error) {
      if (error.name === 'TimeoutError') {
        if (page) {
          const pause = await pauseReason(page).catch(() => null);
          if (pause) return pause;
        }
        return { status: 'timeout', message: 'Gemini Web timed out.' };
      }
      throw error;
    } finally {
      if (plan.mode === 'persistent') await context?.close();
      else {
        try {
          if (child && browser) {
            const session = await browser.newBrowserCDPSession().catch(() => null);
            await session?.send('Browser.close').catch(() => {});
          } else {
            await page?.close().catch(() => {});
          }
          await browser?.close().catch(() => {});
        } finally {
          if (child?.pid && child.exitCode === null && !child.signalCode) child.kill();
        }
      }
    }
  }

  function login({ timeoutMs = 300000 } = {}) {
    return withPage(false, timeoutMs, async (page, input, end) => {
      await page.goto(home, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
      while (Date.now() < end) {
        if (await input.isVisible() && !await pauseReason(page)) {
          return { ok: true, status: 'logged_in', profileDir };
        }
        await delay(300);
      }
      return { ok: false, status: 'timeout', message: 'Sign-in timed out.' };
    });
  }

  function runPrompt({ url, title, prompt, model, webSearch = true, headless = false, timeoutMs = 180000 }) {
    if (url && !/^https:\/\/gemini\.google\.com\/app\/[\w-]+(?:[?#].*)?$/.test(url)) {
      throw new Error('Invalid Gemini conversation URL');
    }
    return withPage(headless, timeoutMs, async (page, input, end) => {
      await page.goto(url || home, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
      const answers = page.locator('model-response');
      const stop = page.locator('button[aria-label*="stop" i]:visible, button[data-test-id="stop-button"]:visible');
      let before, selectedModel;
      let previous = '';
      let changedAt = 0;
      while (Date.now() < end) {
        const pause = await pauseReason(page);
        if (pause) return pause;
        if (new URL(page.url()).origin !== new URL(home).origin) throw new Error('Unexpected Gemini redirect');
        if (before === undefined && await input.isVisible()) {
          const options = { timeout: Math.max(1, Math.min(5000, end - Date.now())) };
          selectedModel = await selectBestModel(page, model, options);
          await ensureWebSearchEnabled(page, webSearch, options);
          before = await answers.count();
          await input.fill('Task: ' + title + '\n\n' + prompt, options);
          await input.press('Enter', options);
        } else if (before !== undefined && await answers.count() > before) {
          const messages = answers.last().locator('message-content:visible');
          const body = await messages.count() ? messages : answers.last().locator('.markdown:visible');
          const response = (await body.allInnerTexts()).join('\n\n').trim();
          if (!response || response !== previous || await stop.count()) {
            previous = response;
            changedAt = Date.now();
          } else if (Date.now() - changedAt >= 1800 && /^\/app\/[\w-]+$/.test(new URL(page.url()).pathname)) {
            const current = page.url();
            return { status: 'succeeded', response, url: current, title, selectedModel,
              renamed: await renameChat(page, current, title) };
          }
        }
        await delay(300);
      }
      return { status: 'timeout', message: 'Timed out waiting for a Gemini response.' };
    });
  }
  return { login, runPrompt };
}
