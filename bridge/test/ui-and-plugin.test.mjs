import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BRIDGE_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(BRIDGE_DIR, '..');

function walkFiles(dir, { ignore = new Set(['node_modules', '.git']) } = {}) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ignore.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, { ignore }));
    } else {
      results.push(full);
    }
  }
  return results;
}

function parseYamlFrontmatter(markdown) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  if (!match) return null;
  return match[1];
}

// Detects decorative emojis (Extended Pictographic characters excluding ASCII digits/symbols)
const DECORATIVE_EMOJI_RE = /[\p{Extended_Pictographic}]/u;

describe('UI bundle audit (bridge/ui/dist/console.html)', () => {
  const distPath = path.join(BRIDGE_DIR, 'ui', 'dist', 'console.html');
  const srcAppPath = path.join(BRIDGE_DIR, 'ui', 'src', 'app.mjs');

  it('exists, is non-empty, and is strictly under 200KB', () => {
    assert.equal(fs.existsSync(distPath), true, 'bridge/ui/dist/console.html must exist');
    const size = fs.statSync(distPath).size;
    assert.ok(size > 1024, `UI bundle unexpectedly tiny (${size} bytes)`);
    assert.ok(size < 200 * 1024, `UI bundle must be < 200KB, got ${(size / 1024).toFixed(2)}KB`);
  });

  it('satisfies strict default-src none CSP (zero external http/https script/link/font tags)', () => {
    const html = fs.readFileSync(distPath, 'utf8');
    assert.equal(/<script[^>]+src\s*=\s*["']https?:\/\//i.test(html), false, 'External <script src> is forbidden');
    assert.equal(/<link[^>]+href\s*=\s*["']https?:\/\//i.test(html), false, 'External <link href> is forbidden');
    assert.equal(/@import\s+url\(\s*["']?https?:\/\//i.test(html), false, 'External CSS @import is forbidden');
    assert.ok(/<style[\s>]/i.test(html), 'Expected inlined <style> block');
    assert.ok(/<script[\s>]/i.test(html), 'Expected inlined <script> block');
  });

  it('has zero decorative emojis, zero sidecar:// links, and zero browser storage usage in UI source', () => {
    const html = fs.readFileSync(distPath, 'utf8');
    const srcApp = fs.readFileSync(srcAppPath, 'utf8');

    assert.equal(DECORATIVE_EMOJI_RE.test(html), false, 'UI bundle must not contain decorative emojis');
    assert.equal(/sidecar:\/\//i.test(html), false, 'UI bundle must not reference sidecar://');

    const srcAppNoComments = srcApp
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '');
    assert.equal(/\blocalStorage\b/.test(srcAppNoComments), false, 'UI must not use localStorage');
    assert.equal(/\bsessionStorage\b/.test(srcAppNoComments), false, 'UI must not use sessionStorage');
    assert.equal(/\bindexedDB\b/.test(srcAppNoComments), false, 'UI must not use indexedDB');
    assert.equal(/\bdocument\.cookie\b/.test(srcAppNoComments), false, 'UI must not use document.cookie');
  });

  it('contains SEP-1865 CSS tokens with fallbacks, animate-shimmer-text, and AGY host integrations', () => {
    const html = fs.readFileSync(distPath, 'utf8');
    const requiredTokens = [
      '--color-background-primary',
      '--color-background-secondary',
      '--color-background-tertiary',
      '--color-background-info',
      '--color-text-primary',
      '--color-text-secondary',
      '--color-text-tertiary',
      '--color-text-success',
      '--color-text-warning',
      '--color-text-danger',
      '--color-border-primary',
      '--color-border-secondary',
      '--color-ring-primary',
      '--font-sans',
    ];
    for (const token of requiredTokens) {
      assert.ok(html.includes(token), `Missing SEP-1865 CSS token: ${token}`);
      assert.ok(
        new RegExp(`var\\(${token},`).test(html),
        `Token ${token} must include an inline fallback var(${token}, ...)`,
      );
    }

    assert.ok(html.includes('animate-shimmer-text'), 'Missing animate-shimmer-text class');
    assert.ok(html.includes('tabular-nums'), 'Missing tabular-nums styling');
    assert.ok(html.includes('com.google.antigravity/toggle-aux-pane'), 'Missing toggle-aux-pane fileView integration');
    assert.ok(html.includes('app_get_state'), 'Missing app_get_state call');
    assert.ok(html.includes('app_set_preferences'), 'Missing app_set_preferences call');
    assert.ok(html.includes('app_auth_login'), 'Missing app_auth_login call');
    assert.ok(html.includes('app_control'), 'Missing app_control call');
    assert.ok(html.includes('plugin-footer'), 'Missing plugin lifecycle footer element');
    assert.ok(html.includes('plugin-drawer'), 'Missing collapsible plugin lifecycle drawer');
    assert.ok(html.includes('updateAvailable'), 'Missing updateAvailable handling in UI bundle');
    assert.ok(html.includes('job-detail'), 'Missing expandable live Active job monitor drawer');
    assert.ok(html.includes('job-timeline'), 'Missing live Active job timeline view');
    assert.ok(
      html.includes('id="routing-profile-group"') || html.includes('id=routing-profile-group'),
      'Missing #routing-profile-group segmented control',
    );
    assert.ok(
      html.includes('id="model-catalog-strip"') || html.includes('id=model-catalog-strip'),
      'Missing #model-catalog-strip live catalog display',
    );
    assert.ok(html.includes('routingProfile'), 'Missing routingProfile preference payload');
    assert.ok(html.includes('id="superagent-badge"') || html.includes('id=superagent-badge'), 'Missing #superagent-badge element');
    assert.ok(html.includes('.job-tag-agy') && html.includes('job-tag-agy'), 'Missing .job-tag-agy badge styling and usage');
    assert.ok(html.includes('.job-tag-codex') && html.includes('job-tag-codex'), 'Missing .job-tag-codex badge styling and usage');
    assert.ok(html.includes('.job-routing-reason') && html.includes('job-routing-reason'), 'Missing .job-routing-reason styling and usage');
    assert.ok(html.includes('.recent-model') && html.includes('recent-model'), 'Missing .recent-model pill styling and usage');

    for (const forbidden of [
      'quota-policy-drawer',
      'select-model',
      'effort-group',
      'btn-quota-policy',
      'job-tag-fallback',
      'renderModelAndEffort',
      'renderQuotaPolicy',
    ]) {
      assert.equal(html.includes(forbidden), false, `Legacy control or dead code "${forbidden}" must be removed`);
    }
  });

  it('renders routing profile switcher, live model catalog, routingReason, and handles app_set_preferences in bundled runtime', async () => {
    const html = fs.readFileSync(distPath, 'utf8');
    const scriptMatch = /<script>([\s\S]*)<\/script>/i.exec(html);
    assert.ok(scriptMatch, 'Expected inline <script> in console.html');

    const byId = new Map();
    const doc = { activeElement: null };
    const mkNode = (tag, id = null) => {
      const children = [];
      const attrs = new Map();
      const listeners = new Map();
      const classes = new Set();
      let _text = '';
      const node = {
        tagName: String(tag).toUpperCase(),
        id: id || '',
        hidden: false,
        disabled: false,
        value: '',
        tabIndex: 0,
        scrollTop: 0,
        scrollHeight: 0,
        title: '',
        dataset: {},
        parentNode: null,
        style: { setProperty() {}, getBoundingClientRect: () => ({ height: 400 }) },
        children,
        get childElementCount() { return children.length; },
        get className() { return [...classes].join(' '); },
        set className(v) {
          classes.clear();
          for (const c of String(v || '').split(/\s+/).filter(Boolean)) classes.add(c);
        },
        classList: {
          add: (...cs) => cs.forEach((c) => classes.add(c)),
          remove: (...cs) => cs.forEach((c) => classes.delete(c)),
          toggle: (c, f) => (f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : f ? classes.add(c) : classes.delete(c)),
          contains: (c) => classes.has(c),
        },
        get textContent() { return _text; },
        set textContent(v) {
          _text = v == null ? '' : String(v);
          if (_text === '') children.length = 0;
        },
        setAttribute(k, v) {
          attrs.set(k, String(v));
          if (k === 'class') node.className = v;
        },
        getAttribute(k) { return attrs.get(k) ?? null; },
        appendChild(c) {
          if (c && typeof c === 'object') c.parentNode = node;
          children.push(c);
          return c;
        },
        append(...items) {
          for (const c of items) {
            const child = typeof c === 'string' ? { textContent: c, children: [] } : c;
            if (child && typeof child === 'object') child.parentNode = node;
            children.push(child);
          }
        },
        addEventListener(ev, fn) {
          if (!listeners.has(ev)) listeners.set(ev, []);
          listeners.get(ev).push(fn);
        },
        removeEventListener() {},
        dispatchEvent(ev) {
          const eventObj = { target: node, key: '', preventDefault() {}, ...ev };
          let cur = node;
          while (cur) {
            const fns = cur._listeners?.get(eventObj.type) || [];
            for (const fn of fns) fn(eventObj);
            cur = cur.parentNode;
          }
        },
        _listeners: listeners,
        focus() { doc.activeElement = node; },
        querySelectorAll(sel) {
          const out = [];
          const cleanSel = sel.replace(/:not\([^)]*\)/g, '');
          const cls = cleanSel.startsWith('.') ? cleanSel.slice(1) : null;
          const walk = (n) => {
            for (const c of n.children || []) {
              if (cls && c.classList && c.classList.contains(cls) && !c.disabled) out.push(c);
              walk(c);
            }
          };
          walk(node);
          return out;
        },
        getBoundingClientRect: () => ({ height: 400 }),
        closest(sel) {
          const cls = sel.startsWith('.') ? sel.slice(1) : null;
          let cur = node;
          while (cur) {
            if (cls && cur.classList && cur.classList.contains(cls)) return cur;
            cur = cur.parentNode;
          }
          return null;
        },
      };
      if (id) byId.set(id, node);
      return node;
    };

    for (const m of html.matchAll(/\bid=(?:"([^"]+)"|([a-zA-Z0-9_-]+))/g)) {
      const id = m[1] || m[2];
      if (!byId.has(id)) mkNode('div', id);
    }

    const profileGroup = byId.get('routing-profile-group');
    for (const profile of ['balanced', 'quality', 'saver']) {
      const btn = mkNode('button');
      btn.className = 'seg-btn';
      btn.dataset.profile = profile;
      btn.setAttribute('role', 'radio');
      btn.setAttribute('aria-checked', 'false');
      profileGroup.appendChild(btn);
    }

    const rootDocEl = mkNode('html');
    const bodyEl = mkNode('body');
    const msgListeners = [];
    const setPreferenceCalls = [];
    const mockState = {
      auth: { signedIn: true },
      driver: { status: 'ready', active: 'exec' },
      superagent: {
        conversationId: 'conv-1',
        modelId: 'gemini-3-neon',
        displayName: 'Gemini 3 Neon',
        shortName: 'Neon',
        clientSurface: 'ide',
      },
      routing: {
        profile: 'balanced',
        profiles: ['balanced', 'quality', 'saver'],
      },
      models: {
        defaultModel: 'gpt-6.3-astra',
        latestSol: 'gpt-6.2-sol',
        latestAstra: 'gpt-6.3-astra',
        available: [
          { id: 'gpt-6.2-sol', label: 'gpt-6.2-sol', isDefault: true },
          { id: 'gpt-6.3-astra', label: 'gpt-6.3-astra' },
          { id: 'gpt-6.1-terra', label: 'gpt-6.1-terra' },
        ],
      },
      quota: { source: 'local', fiveHour: { calls: 1, tokens: 100 }, weekly: { calls: 2, tokens: 200 } },
      cache: { sessionHitRate: 0.75, sevenDayHitRate: 0.65, dailySparkline: [0.5, 0.7] },
      activeJobs: [
        {
          family: 'agy',
          jobId: 'agy-1',
          scopeKey: 'ui-audit',
          mode: 'subagent',
          model: 'flash',
          requestedModel: 'flash',
          resolvedModel: 'gemini-3-Hydrogen-high',
          effort: null,
          routingReason: 'Frontend UI task routed to Hydrogen Flash under Balanced profile',
          objective: 'Audit UI layout',
          targetFiles: ['bridge/ui/src/app.mjs'],
          status: 'running',
          phase: 'executing',
          liveActivity: 'Checking CSS tokens',
          timeline: ['Started'],
          reasoningLines: ['Verifying SEP-1865'],
          messagePreview: 'Inspecting styles',
          liveUsage: { inputTokens: 1200, cachedInputTokens: 600, outputTokens: 300 },
          elapsedSec: 12,
          worktreePath: null,
          logUri: 'file:///tmp/agy.log',
          diffUri: null,
          reportUri: 'file:///tmp/agy.md',
        },
        {
          family: 'codex',
          jobId: 'codex-1',
          scopeKey: 'bridge-fix',
          mode: 'execute',
          model: 'gpt-6.2-sol',
          requestedModel: 'gpt-6.2-sol',
          resolvedModel: 'gpt-6.2-sol',
          effort: 'high',
          routingReason: 'Multi-file backend fix on Sol 6.2 with high effort',
          objective: 'Fix bridge',
          targetFiles: [],
          status: 'running',
          phase: 'executing',
          liveActivity: 'Running tests',
          timeline: [],
          reasoningLines: [],
          messagePreview: '',
          liveUsage: null,
          elapsedSec: 25,
          worktreePath: null,
          logUri: 'file:///tmp/codex.log',
          diffUri: null,
          reportUri: null,
        },
      ],
      pendingWorktrees: [],
      threads: [],
      recentRuns: Array.from({ length: 10 }, (_, idx) => ({
        family: idx % 2 === 0 ? 'agy' : 'codex',
        jobId: `job-${idx}`,
        scopeKey: `scope-${idx}`,
        status: 'completed',
        model: idx % 2 === 0 ? 'flash' : 'gpt-6.2-sol',
        requestedModel: idx % 2 === 0 ? 'flash' : 'gpt-6.2-sol',
        resolvedModel: idx % 2 === 0 ? 'gemini-3-Hydrogen-high' : 'gpt-6.2-sol',
        effort: idx % 2 === 0 ? null : 'high',
        routingReason: idx === 0 ? 'Routed to Hydrogen Flash for balanced speed' : null,
        elapsedSec: 10 + idx,
        hitRate: idx % 2 === 0 ? null : 0.82,
        finishedAt: Date.now() - idx * 60_000,
        logUri: `file:///tmp/run-${idx}.log`,
        diffUri: null,
        reportUri: `file:///tmp/run-${idx}.md`,
      })),
    };

    const windowObj = {
      innerWidth: 340,
      innerHeight: 600,
      addEventListener(ev, fn) { if (ev === 'message') msgListeners.push(fn); },
      removeEventListener(ev, fn) {
        const i = msgListeners.indexOf(fn);
        if (i !== -1) msgListeners.splice(i, 1);
      },
      parent: {
        postMessage(msg) {
          if (msg && msg.method === 'ui/initialize') {
            queueMicrotask(() => {
              const resp = {
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  protocolVersion: '2026-01-26',
                  hostInfo: { name: 'agy-test', version: '1.0.0' },
                  hostCapabilities: { openLinks: {}, serverTools: {} },
                  hostContext: { theme: 'dark' },
                },
              };
              for (const fn of [...msgListeners]) fn({ data: resp, source: windowObj.parent });
            });
          } else if (msg && msg.method === 'tools/call' && msg.params?.name === 'app_get_state') {
            queueMicrotask(() => {
              const resp = {
                jsonrpc: '2.0',
                id: msg.id,
                result: { content: [{ type: 'text', text: JSON.stringify(mockState) }] },
              };
              for (const fn of [...msgListeners]) fn({ data: resp, source: windowObj.parent });
            });
          } else if (msg && msg.method === 'tools/call' && msg.params?.name === 'app_set_preferences') {
            const args = msg.params.arguments || {};
            setPreferenceCalls.push(args);
            if (args.routingProfile) {
              mockState.routing.profile = args.routingProfile;
            }
            queueMicrotask(() => {
              const resp = {
                jsonrpc: '2.0',
                id: msg.id,
                result: { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] },
              };
              for (const fn of [...msgListeners]) fn({ data: resp, source: windowObj.parent });
            });
          }
        },
      },
    };

    const ctx = {
      window: windowObj,
      self: windowObj,
      document: {
        hidden: false,
        documentElement: rootDocEl,
        head: mkNode('head'),
        body: bodyEl,
        get activeElement() { return doc.activeElement; },
        set activeElement(v) { doc.activeElement = v; },
        getElementById: (id) => byId.get(id) || null,
        createElement: (tag) => mkNode(tag),
        createElementNS: (_ns, tag) => mkNode(tag),
        createTextNode: (t) => ({ textContent: String(t), children: [] }),
        addEventListener() {},
      },
      navigator: {},
      ResizeObserver: class { observe() {} disconnect() {} },
      requestAnimationFrame: (cb) => setTimeout(cb, 0).unref(),
      console: { debug() {}, log() {}, warn() {}, error() {} },
      setTimeout: (fn, ms, ...args) => setTimeout(fn, ms, ...args).unref(),
      clearTimeout,
      setInterval: () => 0,
      clearInterval() {},
      URL,
    };
    ctx.window.window = windowObj;
    vm.createContext(ctx, { codeGeneration: { strings: false, wasm: false } });
    vm.runInContext(scriptMatch[1], ctx);

    await new Promise((r) => setTimeout(r, 80));

    const saBadge = byId.get('superagent-badge');
    assert.equal(saBadge.hidden, false, '#superagent-badge should be visible');
    assert.equal(saBadge.textContent, 'Super: Neon');
    assert.equal(saBadge.title, 'Superagent: Gemini 3 Neon');

    // Verify 3-way routing profile switcher initial state + click/keydown -> app_set_preferences
    const profileBtns = profileGroup.querySelectorAll('.seg-btn');
    assert.equal(profileBtns.length, 3);
    assert.equal(profileBtns[0].getAttribute('aria-checked'), 'true');
    assert.equal(profileBtns[1].getAttribute('aria-checked'), 'false');

    profileBtns[1].focus();
    profileBtns[1].dispatchEvent({ type: 'click' });
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(JSON.parse(JSON.stringify(setPreferenceCalls[0])), { routingProfile: 'quality' });
    assert.equal(profileBtns[1].getAttribute('aria-checked'), 'true');

    profileBtns[1].dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(JSON.parse(JSON.stringify(setPreferenceCalls[1])), { routingProfile: 'saver' });
    assert.equal(profileBtns[2].getAttribute('aria-checked'), 'true');

    // Verify read-only live model catalog strip
    const catalogStrip = byId.get('model-catalog-strip');
    assert.equal(catalogStrip.children.length, 3);
    assert.equal(catalogStrip.children[0].textContent, 'Astra 6.3');
    assert.equal(catalogStrip.children[1].textContent, 'Sol 6.2');
    assert.equal(catalogStrip.children[2].textContent, '+3');
    assert.match(catalogStrip.children[2].title, /gpt-6\.1-terra/);

    const activeList = byId.get('active-jobs-list');
    assert.equal(activeList.children.length, 2, 'Expected 2 active jobs (1 AGY + 1 CODEX)');
    const agyCard = activeList.children[0];
    const codexCard = activeList.children[1];
    assert.equal(agyCard.querySelectorAll('.job-tag-agy').length, 1);
    assert.equal(agyCard.querySelectorAll('.job-tag-fallback').length, 0);
    assert.equal(agyCard.querySelectorAll('.job-tag-model')[0].textContent, 'flash · Hydrogen');
    assert.equal(agyCard.querySelectorAll('.job-routing-reason').length, 1);
    assert.equal(
      agyCard.querySelectorAll('.job-routing-reason')[0].textContent,
      'Frontend UI task routed to Hydrogen Flash under Balanced profile',
    );
    const agyActionLabels = agyCard.querySelectorAll('.btn-ghost').map((b) => b.textContent);
    assert.equal(agyActionLabels.includes('Cancel'), false, 'Running AGY subagent must NOT show Cancel button');
    assert.ok(agyActionLabels.includes('Report') && agyActionLabels.includes('Log'));
    assert.equal(codexCard.querySelectorAll('.job-tag-codex').length, 1);
    assert.equal(codexCard.querySelectorAll('.job-tag-model')[0].textContent, 'sol · high');
    assert.equal(
      codexCard.querySelectorAll('.job-routing-reason')[0].textContent,
      'Multi-file backend fix on Sol 6.2 with high effort',
    );
    const codexActionLabels = codexCard.querySelectorAll('.btn-ghost').map((b) => b.textContent);
    assert.ok(codexActionLabels.includes('Cancel'), 'Running Codex worker must keep Cancel button');

    const recentList = byId.get('recent-list');
    assert.equal(recentList.children.length, 8, 'RECENT RUNS must render up to 8 dual-family runs');
    assert.equal(recentList.children[0].querySelectorAll('.job-tag-agy').length, 1);
    assert.equal(recentList.children[0].querySelectorAll('.recent-model')[0].textContent, 'flash · Hydrogen');
    assert.equal(recentList.children[0].querySelectorAll('.job-tag-fallback').length, 0);
    assert.match(recentList.children[0].title, /Routed to Hydrogen Flash for balanced speed/);
    assert.equal(recentList.children[1].querySelectorAll('.job-tag-codex').length, 1);
    assert.equal(recentList.children[1].querySelectorAll('.recent-model')[0].textContent, 'sol · high');
    assert.equal(recentList.children[1].querySelectorAll('.job-tag-fallback').length, 0);
  });
});

describe('Plugin manifests, skills, subagents, and architecture invariants', () => {
  it('has a valid square assets/logo.svg referenced by plugin.json', () => {
    const pluginJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf8'));
    assert.equal(pluginJson.logo, 'assets/logo.svg');

    const logoPath = path.join(REPO_ROOT, 'assets', 'logo.svg');
    assert.equal(fs.existsSync(logoPath), true, 'assets/logo.svg must exist');
    const svg = fs.readFileSync(logoPath, 'utf8').trim();
    assert.ok(svg.startsWith('<svg') && svg.endsWith('</svg>'), 'assets/logo.svg must be valid SVG markup');
    assert.match(svg, /viewBox="0 0 128 128"/, 'assets/logo.svg should have square 128x128 viewBox');
    assert.equal(/<script/i.test(svg), false, 'assets/logo.svg must not contain script tags');
    assert.equal(/https?:\/\/(?!www\.w3\.org\/2000\/svg)/i.test(svg), false, 'assets/logo.svg must not reference external URLs');
  });
  it('has NO rules/AGENTS.md anywhere in the repository (zero always-on rules)', () => {
    const allFiles = walkFiles(REPO_ROOT);
    const rulesAgents = allFiles.filter((f) => /[/\\]rules[/\\]AGENTS\.md$/i.test(f) || /[/\\]AGENTS\.md$/i.test(f));
    assert.deepEqual(rulesAgents, [], `Found forbidden AGENTS.md files: ${rulesAgents.join(', ')}`);
  });

  it('validates plugin.json, mcp_config.json, and hooks.json', () => {
    const pluginJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf8'));
    assert.equal(pluginJson.name, 'codex-orchestrator');
    assert.ok(typeof pluginJson.description === 'string' && pluginJson.description.length > 10);

    const mcpConfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'mcp_config.json'), 'utf8'));
    const srv = mcpConfig.mcpServers?.bridge;
    assert.deepEqual(Object.keys(mcpConfig.mcpServers).sort(), ['bridge', 'web']);
    const web = mcpConfig.mcpServers.web;
    assert.equal(web.command, 'node');
    assert.ok(web.args.includes('${PLUGIN_ROOT}/packages/gemini-web-worker/server.mjs'));
    assert.ok(web.args.includes('--data-dir=${PLUGIN_DATA}'));
    assert.ok(srv, 'mcp_config.json must define mcpServers.bridge');
    assert.equal(srv.command, 'node');
    assert.ok(srv.args.includes('${PLUGIN_ROOT}/bridge/server.mjs'));
    assert.ok(srv.args.some((a) => a.includes('${PLUGIN_DATA}')));
    assert.equal(srv.env.CODEX_NETWORK_ACCESS, 'false');
    assert.equal(srv.env.CODEX_MAX_WAIT_SEC, '90');
    assert.equal(srv.env.CODEX_RECEIPT_MAX_CHARS, '3500');
    assert.equal(srv.env.CODEX_THREAD_MAX_TURNS, '6');
    assert.equal(srv.env.CODEX_TASK_MAX_ROUNDS, '2');

    const hooksJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks.json'), 'utf8'));
    const guard = hooksJson['codex-orchestrator-guard'];
    assert.ok(guard, 'hooks.json must define top-level "codex-orchestrator-guard"');
    for (const event of ['PreInvocation', 'PreToolUse', 'PostToolUse', 'PostInvocation', 'Stop']) {
      assert.ok(Array.isArray(guard[event]) && guard[event].length > 0, `hooks.json missing ${event}`);
    }

    // Verify every referenced hook script exists on disk
    const commands = [];
    for (const entries of Object.values(guard)) {
      for (const entry of entries) {
        if (entry.command) commands.push(entry.command);
        if (Array.isArray(entry.hooks)) {
          for (const h of entry.hooks) {
            if (h.command) commands.push(h.command);
          }
        }
      }
    }
    assert.equal(commands.length, 5);
    for (const cmd of commands) {
      const m = /^node\s+(.+\.mjs)$/.exec(cmd.trim());
      assert.ok(m, `Unexpected hook command format: ${cmd}`);
      assert.equal(fs.existsSync(path.join(REPO_ROOT, m[1])), true, `Hook script missing: ${m[1]}`);
    }
  });

  it('validates skills/agy-orch/SKILL.md, skills/agy-orch-off/SKILL.md, and static Gemini agents/*.md frontmatter & constraints', () => {
    const skillPath = path.join(REPO_ROOT, 'skills', 'agy-orch', 'SKILL.md');
    assert.equal(fs.existsSync(skillPath), true, 'skills/agy-orch/SKILL.md must exist');
    const skillText = fs.readFileSync(skillPath, 'utf8');
    const skillFm = parseYamlFrontmatter(skillText);
    assert.ok(skillFm, 'skills/agy-orch/SKILL.md must have YAML frontmatter');
    assert.match(skillFm, /^name:\s*(?:agy-orch|codex)\b/m);
    assert.match(skillFm, /^description:/m);
    assert.ok(skillText.includes('update_focus') && skillText.includes('update_steps'));
    assert.ok(skillText.includes('replanIf'));

    const offSkillPath = path.join(REPO_ROOT, 'skills', 'agy-orch-off', 'SKILL.md');
    assert.equal(fs.existsSync(offSkillPath), true, 'skills/agy-orch-off/SKILL.md must exist');
    const offSkillText = fs.readFileSync(offSkillPath, 'utf8');
    const offSkillFm = parseYamlFrontmatter(offSkillText);
    assert.ok(offSkillFm, 'skills/agy-orch-off/SKILL.md must have YAML frontmatter');
    assert.match(offSkillFm, /^name:\s*(?:agy-orch|codex)-off\b/m);
    assert.match(offSkillFm, /^description:/m);

    const cfgSkillPath = path.join(REPO_ROOT, 'skills', 'agy-orch-config', 'SKILL.md');
    assert.equal(fs.existsSync(cfgSkillPath), true, 'skills/agy-orch-config/SKILL.md must exist');
    const cfgSkillText = fs.readFileSync(cfgSkillPath, 'utf8');
    const cfgSkillFm = parseYamlFrontmatter(cfgSkillText);
    assert.ok(cfgSkillFm, 'skills/agy-orch-config/SKILL.md must have YAML frontmatter');
    assert.match(cfgSkillFm, /^name:\s*(?:agy-orch|codex)-config\b/m);
    assert.match(cfgSkillFm, /^description:/m);

    for (const agentFile of ['repo-researcher.md', 'frontend-ui.md']) {
      const fullPath = path.join(REPO_ROOT, 'agents', agentFile);
      assert.equal(fs.existsSync(fullPath), true, `agents/${agentFile} must exist`);
      const text = fs.readFileSync(fullPath, 'utf8');
      const fm = parseYamlFrontmatter(text);
      assert.ok(fm, `agents/${agentFile} must have YAML frontmatter`);
      assert.match(fm, /^name:\s*\S+/m);
      assert.match(fm, /^description:/m);
      assert.match(fm, /^subagent:\s*true/m);
      assert.match(text, /NEVER call any `codex_\*`|codex_\*.*FORBIDDEN/i);
      assert.ok(text.includes('3500'), `agents/${agentFile} must specify 3500-char receipt cap`);
    }
  });

  it('enforces zero console.log across bridge production server/core/driver/hook files', () => {
    const bridgeFiles = walkFiles(BRIDGE_DIR, {
      ignore: new Set(['node_modules', 'test', 'ui']),
    }).filter((f) => f.endsWith('.mjs'));

    assert.ok(bridgeFiles.length >= 10, `Expected >=10 bridge .mjs files, found ${bridgeFiles.length}`);
    for (const file of bridgeFiles) {
      const content = fs.readFileSync(file, 'utf8');
      assert.equal(
        /\bconsole\.log\s*\(/.test(content),
        false,
        `Forbidden console.log() found in ${path.relative(REPO_ROOT, file)}`,
      );
    }
  });
});
