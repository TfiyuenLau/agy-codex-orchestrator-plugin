import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAgyCommand } from '../core/agy-usage.mjs';
import { createAgyWorker, WorkerError } from './driver.mjs';

const resolvers = [
  createRequire(import.meta.url),
  createRequire(new URL('../../bridge/package.json', import.meta.url)),
  createRequire(new URL('../../gemini-gateway/package.json', import.meta.url)),
];
const maxTotalFileBytes = 64_000;
const readOnly = { readOnlyHint: true, openWorldHint: true };

function loadDependency(id) {
  for (const require of resolvers) {
    let entry;
    try {
      entry = require.resolve(id);
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') throw error;
      continue;
    }
    return require(entry);
  }
  throw new Error(`AGY MCP dependency unavailable: ${id}`);
}

function result(value, isError = false) {
  return {
    structuredContent: value,
    content: [{ type: 'text', text: isError ? value.summary : JSON.stringify(value) }],
    ...(isError ? { isError } : {}),
  };
}

export function createAgyMcpServer({ worker }) {
  const { McpServer } = loadDependency('@modelcontextprotocol/sdk/server/mcp.js');
  const { z } = loadDependency('zod');
  const server = new McpServer({ name: 'agy-worker', version: '1.3.0' });

  server.registerTool('agy_quota', {
    description: 'Read the live AGY Gemini and Claude/GPT usage windows.',
    annotations: readOnly,
  }, async () => result(await worker.readQuota() ?? { source: 'agy-cli', gemini: null, claudeGpt: null }));

  server.registerTool('agy_review', {
    description: 'Review supplied file text in read-only mode with AGY. File text is limited to 64,000 UTF-8 bytes in total.',
    annotations: readOnly,
    inputSchema: {
      objective: z.string(),
      files: z.array(z.object({ name: z.string(), text: z.string() })),
      model: z.string().optional(),
    },
    outputSchema: { status: z.enum(['succeeded', 'failed']), summary: z.string() },
  }, async (args) => {
    const bytes = args.files.reduce((total, { text }) => total + Buffer.byteLength(text), 0);
    if (bytes > maxTotalFileBytes) {
      return result({ status: 'failed', summary: 'File text exceeds the 64,000-byte limit.' }, true);
    }
    try {
      return result({ status: 'succeeded', summary: await worker.review(args) });
    } catch (error) {
      return result({ status: 'failed', summary: error instanceof WorkerError ? error.code : 'agy_failed' }, true);
    }
  });

  return server;
}

async function main() {
  const { StdioServerTransport } = loadDependency('@modelcontextprotocol/sdk/server/stdio.js');
  const { getDefaultEnvironment } = loadDependency('@modelcontextprotocol/sdk/client/stdio.js');
  const worker = createAgyWorker({ agyCommand: resolveAgyCommand(), environment: getDefaultEnvironment() });
  const server = createAgyMcpServer({ worker });
  await server.connect(new StdioServerTransport());
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`[agy-worker] ${error.message}\n`);
    process.exitCode = 1;
  });
}
