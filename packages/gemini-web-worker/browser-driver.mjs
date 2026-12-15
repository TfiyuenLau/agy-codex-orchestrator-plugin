import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

const require = createRequire(new URL('../../bridge/package.json', import.meta.url));
const home = 'https://gemini.google.com/app';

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
    const { chromium } = require('playwright-core');
    let context;
    const errors = [];
    for (const channel of channelPreference) {
      try {
        context = await chromium.launchPersistentContext(profileDir, { channel, headless });
        break;
      } catch (error) { errors.push(error); }
    }
    if (!context) throw new AggregateError(errors, 'Cannot launch Chrome or Edge with the Gemini profile');
    try {
      const page = context.pages()[0] ?? await context.newPage();
      const end = Date.now() + timeoutMs;
      const input = page.locator('rich-textarea [contenteditable=true]:visible, [contenteditable=true][role=textbox]:visible, textarea:visible').first();
      return await action(page, input, end);
    } catch (error) {
      if (error.name === 'TimeoutError') {
        const page = context.pages()[0];
        if (page) {
          const pause = await pauseReason(page).catch(() => null);
          if (pause) return pause;
        }
        return { status: 'timeout', message: 'Gemini Web timed out.' };
      }
      throw error;
    } finally { await context.close(); }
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

  function runPrompt({ url, title, prompt, model, headless = false, timeoutMs = 180000 }) {
    if (url && !/^https:\/\/gemini\.google\.com\/app\/[\w-]+(?:[?#].*)?$/.test(url)) {
      throw new Error('Invalid Gemini conversation URL');
    }
    return withPage(headless, timeoutMs, async (page, input, end) => {
      await page.goto(url || home, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
      const answers = page.locator('model-response');
      const stop = page.locator('button[aria-label*="stop" i]:visible, button[data-test-id="stop-button"]:visible');
      let before;
      let previous = '';
      let changedAt = 0;
      while (Date.now() < end) {
        const pause = await pauseReason(page);
        if (pause) return pause;
        if (new URL(page.url()).origin !== new URL(home).origin) throw new Error('Unexpected Gemini redirect');
        if (before === undefined && await input.isVisible()) {
          const options = { timeout: Math.max(1, Math.min(5000, end - Date.now())) };
          if (model) {
            await page.locator('button[data-test-id*="bard-mode"], button[aria-label*="model" i]').first().click(options);
            await page.getByText(model, { exact: true }).last().click(options);
          }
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
            return { status: 'succeeded', response, url: current, title,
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
