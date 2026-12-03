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

const trimUnusedZodPlugin = {
  name: 'trim-unused-zod',
  setup(buildApi) {
    // Zod v4 re-exports ~40 non-English locale packs (~150KB) from locales/index.js.
    // Keep English error messages intact while stripping unused locale bundles.
    buildApi.onLoad({ filter: /[\\/]zod[\\/]v4[\\/]locales[\\/]index\.js$/ }, () => ({
      contents: 'export { default as en } from "./en.js";\n',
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
      plugins: [trimUnusedZodPlugin],
    }),
  ]);

  const cssResult = await esbuild.transform(rawCss, {
    loader: 'css',
    minify: true,
    legalComments: 'none',
  });

  const bundledJs = jsResult.outputFiles[0]?.text ?? '';
  const minifiedCss = cssResult.code.trim();

  // Escape any accidental closing script/style sequences inside bundled content
  const safeJs = bundledJs.replace(/<\/script/gi, '<\\/script');
  const safeCss = minifiedCss.replace(/<\/style/gi, '<\\/style');

  const compactTemplate = htmlTemplate
    .replace(/<!--(?!\s*INLINE_(?:STYLES|SCRIPT)\s*-->)[\s\S]*?-->/g, '')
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
