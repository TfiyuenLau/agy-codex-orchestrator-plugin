import express from 'express';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { createOAuth } from './oauth.mjs';
import { projectIdPattern, taskIdPattern } from './store.mjs';

const projectId = z.string().regex(projectIdPattern);
const taskId = z.string().regex(taskIdPattern);
const readOnly = { readOnlyHint: true, openWorldHint: false };

function result(value) {
  return { structuredContent: value, content: [{ type: 'text', text: JSON.stringify(value) }] };
}

function escapeHtmlAttr(value) {
  return value.replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

export function makeMcpServer(tasks) {
  const server = new McpServer({ name: 'gemini-gateway', version: '0.1.0' });
  server.registerTool('gateway_ping', {
    description: 'Check connectivity to the local gateway. Returns a fixed string and does not use any model quota.',
    annotations: readOnly,
  }, () => result({ message: 'Gemini Gateway is connected.' }));
  if (!tasks) return server;
  server.registerTool('project_context', {
    description: 'List locally registered project IDs and allowed relative file paths. Use these values to submit a review.',
    inputSchema: { projectId: projectId.optional() },
    annotations: readOnly,
  }, (args) => result({ projects: tasks.projects(args?.projectId) }));
  server.registerTool('submit_task', {
    description: 'Queue a read-only code review for registered files. Supply a unique request ID and reuse it only when retrying the same request.',
    inputSchema: {
      projectId,
      requestId: z.string().regex(/^[\w-]{1,64}$/),
      worker: z.enum(['codex', 'agy']).optional(),
      objective: z.string().trim().min(1).max(2000),
      targetFiles: z.array(z.string().min(1).max(240)).min(1).max(12),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, (args) => result(tasks.submit(args)));
  for (const name of ['gateway_task_status', 'task_status']) {
    server.registerTool(name, {
      description: 'Wait for completion or local approval and return the latest task status. Set waitSec to 0 to poll immediately.',
      inputSchema: { projectId, taskId, waitSec: z.number().finite().optional().describe('Seconds to wait (default 15, maximum 25).') },
      annotations: readOnly,
    }, async (args) => result(await tasks.waitStatus(args.projectId, args.taskId, args.waitSec)));
  }
  server.registerTool('quota_status', {
    description: 'Read Codex and AGY usage windows and the local AGY weekly approval threshold.',
    annotations: { ...readOnly, openWorldHint: true },
  }, async () => result(await tasks.quota()));
  return server;
}

export function createApp({ publicUrl, dataDir, pairingCode, rePair, pairingUpdate, tasks, permitRedirect }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use((req, res, next) => {
    const started = Date.now();
    res.on('finish', () => {
      if (process.env.NODE_ENV === 'test') return;
      const ms = Date.now() - started;
      process.stderr.write(`[http] ${req.method} ${req.originalUrl.split('?')[0]} -> ${res.statusCode} (${ms}ms)\n`);
    });
    next();
  });
  const issuer = new URL(publicUrl);
  if (issuer.pathname !== '/' || issuer.search || issuer.hash || issuer.username || issuer.password) {
    throw new Error('The public URL must be an HTTPS origin.');
  }
  const resource = new URL('/mcp', issuer);
  const oauth = createOAuth({ resource, dataDir, pairingCode, rePair, pairingUpdate, permitRedirect });
  app.locals.pairingOpen = oauth.pairingOpen;
  app.use(mcpAuthRouter({
    provider: oauth.provider, issuerUrl: issuer, resourceServerUrl: resource, scopesSupported: [oauth.scope],
    authorizationOptions: { rateLimit: { validate: { xForwardedForHeader: false } } },
    tokenOptions: { rateLimit: { validate: { xForwardedForHeader: false } } },
    clientRegistrationOptions: { rateLimit: { validate: { xForwardedForHeader: false } } },
    revocationOptions: { rateLimit: { validate: { xForwardedForHeader: false } } },
  }));
  // RFC 9728 root Protected Resource Metadata fallback for clients that probe the origin root
  app.get('/.well-known/oauth-protected-resource', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({
      resource: resource.href,
      authorization_servers: [issuer.href],
      scopes_supported: [oauth.scope],
    });
  });
  app.post('/pair', express.urlencoded({ extended: false, limit: '2kb' }), (req, res) => {
    const callback = oauth.pair(req.body?.request, req.body?.code);
    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'no-referrer');
    if (!callback) {
      res.status(403).send('Pairing code is invalid, expired, or already used.');
      return;
    }
    if (process.env.NODE_ENV !== 'test') {
      process.stderr.write(`[oauth] Pairing approved; handing off to ${new URL(callback).origin}\n`);
    }
    const callbackAttribute = escapeHtmlAttr(callback);
    res.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    res.status(200).type('html').send(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="refresh" content="0;url=${callbackAttribute}">
<title>Continue to Gemini</title>
</head>
<body>
<h1>Pairing approved</h1>
<p><a href="${callbackAttribute}">Continue to Gemini</a></p>
</body>
</html>`);
  });
  app.all('/mcp', requireBearerAuth({
    verifier: oauth.provider,
    requiredScopes: [oauth.scope],
    expectedResource: resource,
    resourceMetadataUrl: String(getOAuthProtectedResourceMetadataUrl(resource)),
  }), express.json({ limit: '32kb' }), async (req, res) => {
    const origin = req.get('Origin');
    if (origin && ![issuer.origin, 'https://gemini.google.com'].includes(origin)) {
      res.sendStatus(403);
      return;
    }
    const server = makeMcpServer(tasks);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  app.use((error, _req, res, _next) => {
    if (!res.headersSent) res.status(error.status === 413 ? 413 : error.status === 400 ? 400 : 500).json({ error: 'Request failed.' });
  });
  return app;
}
