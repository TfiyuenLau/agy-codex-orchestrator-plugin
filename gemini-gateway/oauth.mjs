import path from 'node:path';
import { readJson, writeJson } from './store.mjs';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  AccessDeniedError, InvalidClientMetadataError, InvalidGrantError,
  InvalidRequestError, InvalidScopeError, InvalidTokenError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';

const scope = 'mcp:tools';
const tokenLifetime = 3600;
const grantLifetime = 14 * 24 * 3600_000;
export const pairingLifetime = 10 * 60_000;
export const secretHash = (secret) => createHash('sha256').update(secret).digest('hex');
const makeSecret = () => randomBytes(24).toString('base64url');

export function googleRedirect(uri) {
  const url = new URL(uri);
  return url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.hash
    && /^oauth-redirect(?:-sandbox|-test)?\.googleusercontent\.com$/.test(url.hostname)
    && /^\/[ra]\/[A-Za-z0-9_-]+$/.test(url.pathname);
}

export function createOAuth({ resource, dataDir, pairingCode, rePair, pairingUpdate, permitRedirect = googleRedirect }) {
  const issuer = resource.origin;
  const file = dataDir && path.join(dataDir, 'oauth', `${secretHash(issuer)}.json`);
  const saved = file && readJson(file);
  if (saved && saved.issuer !== issuer) throw new Error('Unexpected OAuth issuer in local state.');
  const clients = new Map(saved?.clients);
  let families = new Map((saved?.families ?? []).filter(([, g]) => g.expiresAt > Date.now() && clients.has(g.clientId)));
  function persist(nextFamilies = families) {
    const live = new Map([...nextFamilies].filter(([, grant]) => grant.expiresAt > Date.now()));
    if (file) writeJson(file, { issuer, clients: [...clients], families: [...live] });
    families = live;
  }
  const pending = new Map();
  const codes = new Map();
  const accessTokens = new Map();
  let pairingDigest;
  let pairingExpires = 0;
  let lastUpdate;
  let registrations = 0;
  function rotate(digest, expiresAt) {
    pairingDigest = digest;
    pairingExpires = expiresAt;
    pending.clear();
    codes.clear();
    registrations = 0;
  }
  if (pairingCode && (rePair || !families.size)) rotate(secretHash(pairingCode), Date.now() + pairingLifetime);

  function pairingOpen() {
    const update = pairingUpdate?.();
    if (update && update.digest !== lastUpdate) {
      lastUpdate = update.digest;
      rotate(update.digest, update.expiresAt);
    }
    return pairingDigest && Date.now() < pairingExpires;
  }

  function checkResource(requested) {
    if (requested && requested.href !== resource.href) {
      throw new InvalidRequestError('Unexpected resource.');
    }
  }

  function grantFor(map, key, client) {
    const grant = map.get(key);
    if (!grant || grant.clientId !== client.client_id || grant.expiresAt <= Date.now()) {
      throw new InvalidGrantError('The grant is invalid or has expired.');
    }
    return grant;
  }

  function forgetAccess(session) {
    for (const [key, entry] of accessTokens) if (entry.session === session) accessTokens.delete(key);
  }

  function revoke(session) {
    const next = new Map(families);
    next.delete(session);
    persist(next);
    forgetAccess(session);
  }

  function findRefresh(token, client) {
    const digest = secretHash(token);
    for (const [session, grant] of families) {
      if (grant.clientId !== client.client_id || grant.expiresAt <= Date.now()) continue;
      if (grant.current === digest || grant.spent.includes(digest)) return { session, grant, digest };
    }
    return null;
  }

  function issue(clientId, session, spent = []) {
    const bearer = makeSecret();
    const refresh = makeSecret();
    const grant = { clientId, current: secretHash(refresh), spent, expiresAt: Date.now() + grantLifetime };
    persist(new Map(families).set(session, grant));
    forgetAccess(session);
    accessTokens.set(bearer, { clientId, session, expiresAt: Date.now() + tokenLifetime * 1000 });
    return { access_token: bearer, token_type: 'Bearer', expires_in: tokenLifetime, refresh_token: refresh, scope };
  }

  const provider = {
    clientsStore: {
      getClient: (id) => clients.get(id),
      registerClient(client) {
        if (!client.redirect_uris.every(permitRedirect) || !client.redirect_uris.length) {
          if (process.env.NODE_ENV !== 'test') {
            process.stderr.write(`[oauth] Rejected register redirect_uris: ${JSON.stringify(client.redirect_uris)}\n`);
          }
          throw new InvalidClientMetadataError('Use a Gemini OAuth callback URL.');
        }
        if (!pairingOpen() || registrations >= 100) {
          throw new InvalidClientMetadataError('Registration is closed. Start a new pairing session.');
        }
        clients.set(client.client_id, client);
        try { persist(); } catch (error) { clients.delete(client.client_id); throw error; }
        registrations++;
        return client;
      },
    },
    async authorize(client, params, response) {
      if (!pairingOpen()) throw new AccessDeniedError('Pairing has expired.');
      if (params.scopes?.some((entry) => entry !== scope)) throw new InvalidScopeError('Invalid scope.');
      checkResource(params.resource);
      const request = randomUUID();
      for (const [id, grant] of pending) if (grant.expiresAt <= Date.now()) pending.delete(id);
      if (pending.size >= 100) throw new AccessDeniedError('Too many pending requests.');
      pending.set(request, { ...params, clientId: client.client_id, expiresAt: pairingExpires });
      response.set('Content-Security-Policy', "default-src 'none'; form-action 'self'; frame-ancestors 'none'");
      response.set('Referrer-Policy', 'no-referrer');
      response.set('Cache-Control', 'no-store');
      response.type('html').send(`<!doctype html><html lang="en"><meta charset="utf-8">
<title>Pair Gemini Gateway</title><h1>Pair Gemini Gateway</h1>
<p>Enter the one-time code displayed by your local gateway.</p>
<form method="post" action="/pair">
<input type="hidden" name="request" value="${request}">
<label>Pairing code <input name="code" type="password" required autocomplete="off"></label>
<button>Authorize</button>
</form></html>`);
    },
    async challengeForAuthorizationCode(client, code) {
      pairingOpen();
      return grantFor(codes, code, client).codeChallenge;
    },
    async exchangeAuthorizationCode(client, code, _verifier, redirectUri, requested) {
      pairingOpen();
      const grant = grantFor(codes, code, client);
      checkResource(requested);
      if (redirectUri !== undefined && redirectUri !== grant.redirectUri) throw new InvalidGrantError('Unexpected redirect URI.');
      codes.delete(code);
      const tokens = issue(grant.clientId, randomUUID());
      pairingDigest = null;
      pending.clear();
      return tokens;
    },
    async exchangeRefreshToken(client, token, scopes, requested) {
      const found = findRefresh(token, client);
      if (!found) throw new InvalidGrantError('The grant is invalid or has expired.');
      const { grant, session, digest } = found;
      if (grant.current !== digest) {
        revoke(session);
        throw new InvalidGrantError('Refresh token replay. Pair again.');
      }
      checkResource(requested);
      if (scopes?.some((entry) => entry !== scope)) throw new InvalidScopeError('Invalid scope.');
      return issue(grant.clientId, session, [...grant.spent, digest]);
    },
    async verifyAccessToken(token) {
      const grant = accessTokens.get(token);
      if (!grant || grant.expiresAt <= Date.now()) throw new InvalidTokenError('Invalid access token.');
      return { token, clientId: grant.clientId, resource, scopes: [scope], expiresAt: Math.floor(grant.expiresAt / 1000) };
    },
    async revokeToken(client, { token }) {
      const session = findRefresh(token, client)?.session ?? accessTokens.get(token)?.session;
      if (families.get(session)?.clientId === client.client_id) revoke(session);
    },
  };
  return {
    provider,
    scope,
    pairingOpen,
    pair(request, code) {
      if (!pairingOpen()) return null;
      const grant = pending.get(request);
      const presented = secretHash(typeof code === 'string' ? code.trim() : '');
      if (!grant || grant.expiresAt <= Date.now()
        || !timingSafeEqual(Buffer.from(pairingDigest), Buffer.from(presented))) return null;
      pending.delete(request);
      const authCode = makeSecret();
      codes.set(authCode, { ...grant, expiresAt: Date.now() + 60_000 });
      const callback = new URL(grant.redirectUri);
      callback.searchParams.set('code', authCode);
      if (grant.state) callback.searchParams.set('state', grant.state);
      return callback.href;
    },
  };
}
