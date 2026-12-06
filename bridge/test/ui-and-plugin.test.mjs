import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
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
    assert.ok(html.includes('Auto (Codex Default)'), 'Missing Auto (Codex Default) model option');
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
    assert.ok(srv, 'mcp_config.json must define mcpServers.bridge');
    assert.equal(srv.command, 'node');
    assert.ok(srv.args.includes('${PLUGIN_ROOT}/bridge/server.mjs'));
    assert.ok(srv.args.some((a) => a.includes('${PLUGIN_DATA}')));
    assert.equal(srv.env.CODEX_NETWORK_ACCESS, 'false');
    assert.equal(srv.env.CODEX_MAX_WAIT_SEC, '45');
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

  it('validates skills/codex/SKILL.md, skills/codex-off/SKILL.md, and static Gemini agents/*.md frontmatter & constraints', () => {
    const skillPath = path.join(REPO_ROOT, 'skills', 'codex', 'SKILL.md');
    assert.equal(fs.existsSync(skillPath), true, 'skills/codex/SKILL.md must exist');
    const skillText = fs.readFileSync(skillPath, 'utf8');
    const skillFm = parseYamlFrontmatter(skillText);
    assert.ok(skillFm, 'skills/codex/SKILL.md must have YAML frontmatter');
    assert.match(skillFm, /^name:\s*codex\b/m);
    assert.match(skillFm, /^description:/m);
    assert.ok(skillText.includes('update_focus') && skillText.includes('update_steps'));
    assert.ok(skillText.includes('replanIf'));

    const offSkillPath = path.join(REPO_ROOT, 'skills', 'codex-off', 'SKILL.md');
    assert.equal(fs.existsSync(offSkillPath), true, 'skills/codex-off/SKILL.md must exist');
    const offSkillText = fs.readFileSync(offSkillPath, 'utf8');
    const offSkillFm = parseYamlFrontmatter(offSkillText);
    assert.ok(offSkillFm, 'skills/codex-off/SKILL.md must have YAML frontmatter');
    assert.match(offSkillFm, /^name:\s*codex-off\b/m);
    assert.match(offSkillFm, /^description:/m);

    const cfgSkillPath = path.join(REPO_ROOT, 'skills', 'codex-config', 'SKILL.md');
    assert.equal(fs.existsSync(cfgSkillPath), true, 'skills/codex-config/SKILL.md must exist');
    const cfgSkillText = fs.readFileSync(cfgSkillPath, 'utf8');
    const cfgSkillFm = parseYamlFrontmatter(cfgSkillText);
    assert.ok(cfgSkillFm, 'skills/codex-config/SKILL.md must have YAML frontmatter');
    assert.match(cfgSkillFm, /^name:\s*codex-config\b/m);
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
