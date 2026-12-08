import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const srcDir = path.join(__dirname, 'src');
const distDir = path.join(__dirname, 'dist');

const htmlTemplatePath = path.join(srcDir, 'index.html');
const cssPath = path.join(srcDir, 'styles.css');
const entryJsPath = path.join(srcDir, 'app.mjs');
const outHtmlPath = path.join(distDir, 'console.html');

function stripDescribeLiterals(code) {
  let out = '';
  let i = 0;
  while (i < code.length) {
    if (code.startsWith('.describe(', i)) {
      const qIdx = i + 10;
      const q = code[qIdx];
      if (q === '"' || q === "'" || q === '`') {
        let j = qIdx + 1;
        while (j < code.length) {
          if (code[j] === '\\') {
            j += 2;
            continue;
          }
          if (code[j] === q) {
            j += 1;
            break;
          }
          j += 1;
        }
        if (code[j] === ')') {
          i = j + 1;
          continue;
        }
      }
    }
    out += code[i];
    i += 1;
  }
  return out;
}

const trimUnusedZodPlugin = {
  name: 'trim-unused-zod',
  setup(buildApi) {
    // Zod v4 re-exports ~40 non-English locale packs (~150KB) from locales/index.js.
    // Strip unused locale packs and keep a minimal English error map (~2.3KB saved).
    buildApi.onLoad({ filter: /[\\/]zod[\\/]v4[\\/]locales[\\/]index\.js$/ }, () => ({
      contents: 'export { default as en } from "./en.js";\n',
      loader: 'js',
    }));
    buildApi.onLoad({ filter: /[\\/]zod[\\/]v4[\\/]locales[\\/]en\.js$/ }, () => ({
      contents:
        'export const parsedType = (d) => (d === null ? "null" : Array.isArray(d) ? "array" : typeof d);\n' +
        'export default function () { return { localeError: (i) => `Invalid ${i?.code || "input"}` }; }\n',
      loader: 'js',
    }));
    // Strip unused schema .describe("...") docstrings and mark schema builders pure in ext-apps.
    buildApi.onLoad({ filter: /[\\/]@modelcontextprotocol[\\/]ext-apps[\\/]dist[\\/]src[\\/]app\.js$/ }, async (args) => {
      let code = stripDescribeLiterals(await fs.readFile(args.path, 'utf8'));
      code = code.replace(/\bQ\.(?=[a-zA-Z_$])/g, '/*@__PURE__*/Q.');
      return { contents: code, loader: 'js' };
    });
    // Mark MCP SDK types.js schema builders pure so unused server-only schemas tree-shake.
    buildApi.onLoad({ filter: /[\\/]@modelcontextprotocol[\\/]sdk[\\/]dist[\\/]esm[\\/]types\.js$/ }, async (args) => {
      let code = await fs.readFile(args.path, 'utf8');
      code = code.replace(/\bz\.(?=[a-zA-Z_$])/g, '/*@__PURE__*/z.');
      code = code.replace(/([A-Z]\w*Schema)\.(extend|loose|strict|pick|omit|partial)\(/g, '/*@__PURE__*/$1.$2(');
      return { contents: code, loader: 'js' };
    });
    // Browser UI never validates Zod format regexes (email/uuid/ipv4/emoji/datetime).
    buildApi.onLoad({ filter: /[\\/]zod[\\/]v4[\\/]core[\\/]regexes\.js$/ }, () => ({
      contents:
        'const r=/.*/,fn=()=>r;\n' +
        'export const cuid=r,cuid2=r,ulid=r,xid=r,ksuid=r,nanoid=r,duration=r,extendedDuration=r,' +
        'guid=r,uuid4=r,uuid6=r,uuid7=r,email=r,html5Email=r,rfc5322Email=r,unicodeEmail=r,' +
        'browserEmail=r,_emoji="",ipv4=r,ipv6=r,cidrv4=r,cidrv6=r,base64=r,base64url=r,hostname=r,' +
        'domain=r,e164=r,date=r,bigint=r,integer=r,number=r,boolean=r,lowercase=r,uppercase=r;\n' +
        'export const uuid=fn,emoji=fn,time=fn,datetime=fn,string=fn;\n' +
        'export { r as null, r as undefined };\n',
      loader: 'js',
    }));
    // Both @modelcontextprotocol/ext-apps and @modelcontextprotocol/sdk/types.js
    // use zod/v4 exclusively; zod-compat.js imports zod/v3 only as a fallback.
    buildApi.onResolve({ filter: /^zod\/v3$/ }, () => ({
      path: 'zod/v3',
      namespace: 'empty-zod-v3',
    }));
    buildApi.onLoad({ filter: /.*/, namespace: 'empty-zod-v3' }, () => ({
      contents:
        'export const ZodFirstPartyTypeKind = {};\n' +
        'export const object = () => { throw new Error("zod/v3 unused"); };\n',
      loader: 'js',
    }));
    // Unused in browser UI iframe (jitless: true under CSP; no z.function() schemas).
    buildApi.onLoad({ filter: /[\\/]zod[\\/]v4[\\/]core[\\/]function\.js$/ }, () => ({
      contents: 'export class $ZodFunction {}\nexport function _function() { return {}; }\nexport { _function as function };\n',
      loader: 'js',
    }));
    buildApi.onLoad({ filter: /[\\/]zod[\\/]v4[\\/]core[\\/]doc\.js$/ }, () => ({
      contents: 'export class Doc { constructor() {} write() {} indented() {} compile() { return () => {}; } }\n',
      loader: 'js',
    }));
    // Server-side JSON Schema export is never used in the browser UI iframe.
    buildApi.onLoad({ filter: /[\\/]zod[\\/]v4[\\/]core[\\/]to-json-schema\.js$/ }, () => ({
      contents:
        'export class JSONSchemaGenerator {}\n' +
        'export function toJSONSchema() { return {}; }\n',
      loader: 'js',
    }));
    buildApi.onResolve({ filter: /^zod-to-json-schema$/ }, () => ({
      path: 'zod-to-json-schema',
      namespace: 'empty-z2js',
    }));
    buildApi.onLoad({ filter: /.*/, namespace: 'empty-z2js' }, () => ({
      contents: 'export function zodToJsonSchema() { return {}; }\n',
      loader: 'js',
    }));
  },
};

async function build() {
  const [htmlTemplate, rawCss, jsResult] = await Promise.all([
    fs.readFile(htmlTemplatePath, 'utf8'),
    fs.readFile(cssPath, 'utf8'),
    esbuild.build({
      entryPoints: [entryJsPath],
      bundle: true,
      minify: true,
      treeShaking: true,
      format: 'iife',
      platform: 'browser',
      target: ['es2022'],
      write: false,
      legalComments: 'none',
      pure: ['console.debug'],
      plugins: [trimUnusedZodPlugin],
    }),
  ]);

  const cssResult = await esbuild.transform(rawCss, {
    loader: 'css',
    minify: true,
    legalComments: 'none',
  });

  const bundledJs = jsResult.outputFiles[0]?.text ?? '';
  // Shorten private CSS fallback variables (--fb-*) without touching public SEP-1865 tokens (--color-*, --font-*).
  let fbIdx = 0;
  const fbMap = new Map();
  const minifiedCss = cssResult.code.trim().replace(/--fb-[a-z-]+/g, (m) => {
    let short = fbMap.get(m);
    if (!short) {
      short = `--f${(fbIdx++).toString(36)}`;
      fbMap.set(m, short);
    }
    return short;
  });

  // Escape any accidental closing script/style sequences inside bundled content
  const safeJs = bundledJs.replace(/<\/script/gi, '<\\/script');
  const safeCss = minifiedCss.replace(/<\/style/gi, '<\\/style');

  const compactTemplate = htmlTemplate
    .replace(/<!--(?!\s*INLINE_(?:STYLES|SCRIPT)\s*-->)[\s\S]*?-->/g, '')
    .replace(/\s*\n\s*/g, ' ')
    .replace(/>\s+</g, '><')
    .trim();

  const finalHtml = compactTemplate
    .replace('<!-- INLINE_STYLES -->', () => `<style>${safeCss}</style>`)
    .replace('<!-- INLINE_SCRIPT -->', () => `<script>${safeJs}</script>`);

  // Sanity-check strict default-src 'none' CSP compliance (no external scripts/links)
  if (/<script\b[^>]*\bsrc=/i.test(finalHtml) || /<link\b[^>]*\bhref=/i.test(finalHtml)) {
    throw new Error('CSP violation: external <script src> or <link href> detected in bundle');
  }

  await fs.mkdir(distDir, { recursive: true });
  await fs.writeFile(outHtmlPath, finalHtml, 'utf8');

  const sizeBytes = Buffer.byteLength(finalHtml, 'utf8');
  const sizeKb = (sizeBytes / 1024).toFixed(2);
  process.stderr.write(`[build:ui] Wrote ${outHtmlPath} (${sizeKb} KB / ${sizeBytes} bytes)\n`);

  if (sizeBytes >= 200 * 1024) {
    throw new Error(`Bundle size ${sizeKb} KB exceeds 200 KB budget`);
  }
}

build().catch((err) => {
  process.stderr.write(`[build:ui] Build failed: ${err?.stack || err}\n`);
  process.exit(1);
});
