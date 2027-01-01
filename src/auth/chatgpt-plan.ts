import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { z } from 'zod';
import { generatePKCE } from './oauth-pkce.js';
import { CodexApiError } from '../proxy/codex-types.js';

const issuer = 'https://auth.openai.com';
export const resource = 'https://api.openai.com/v1';
const permission = 'chatgpt.tokens.use.direct';
const keys = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`));
const tokens = z.object({
  access_token: z.string().min(1), refresh_token: z.string().min(1),
  expires_in: z.number().positive(), scope: z.string(), id_token: z.string().optional(),
});
const profile = z.object({
  client: z.string(), subject: z.string(), email: z.string().optional(),
  access: z.string(), refresh: z.string(), expires: z.number(),
});
type Profile = z.infer<typeof profile>;

async function exchange(fields: Record<string, string>) {
  const res = await fetch(`${issuer}/api/accounts/oauth/token`, {
    method: 'POST', body: new URLSearchParams({ ...fields, resource }),
    signal: AbortSignal.timeout(30000), redirect: 'error',
  });
  if (!res.ok) throw new Error('Authorization failed');
  const result = tokens.parse(await res.json());
  if (!result.scope.split(' ').includes(permission)) throw new Error('Plan access required');
  return result;
}

// The pool uses a reference to this personal connection; it never exports its credentials.
export class ChatGPTPlan {
  onConnectionChange?: () => void;
  private current?: Profile;
  private pending?: { state: string; nonce: string; verifier: string; redirect: string; until: number };
  private refreshing?: Promise<string>;
  private readonly file: string;
  private readonly host: string;

  constructor(directory: string) {
    this.file = join(directory, 'chatgpt-plan.json');
    const saved = existsSync(this.file) ? z.object({ host: z.string(), current: profile.optional() })
      .parse(JSON.parse(readFileSync(this.file, 'utf8'))) : undefined;
    this.current = saved?.current;
    this.host = saved?.host ?? `urn:uuid:${randomUUID()}`;
  }

  private save(current?: Profile) {
    const tmp = `${this.file}.${randomUUID()}`;
    writeFileSync(tmp, JSON.stringify({ host: this.host, current }), { flag: 'wx', mode: 0o600 });
    renameSync(tmp, this.file);
    this.current = current;
  }

  status() { return { connected: !!this.current, email: this.current?.email }; }

  start(origin: string) {
    this.save(this.current);
    const { codeVerifier, codeChallenge } = generatePKCE();
    const state = randomBytes(32).toString('base64url');
    const nonce = randomBytes(32).toString('base64url');
    const redirect = `${origin}/auth/chatgpt/callback`;
    this.pending = { state, nonce, redirect, verifier: codeVerifier, until: Date.now() + 300000 };
    const query = new URLSearchParams({
      client_id: this.current?.client ?? 'dynamic_agent_client',
      ...(!this.current && { agent_name_hint: 'Codex Proxy' }),
      ext_agent_host_id: this.host, response_type: 'code', redirect_uri: redirect,
      scope: `openid profile email offline_access resource.invoke ${permission}`,
      resource, state, nonce, code_challenge_method: 'S256', code_challenge: codeChallenge,
    });
    return `${issuer}/api/accounts/authorize?${query}`;
  }

  async finish(url: URL) {
    const p = this.pending;
    const q = url.searchParams;
    if (!p || p.until <= Date.now() || p.redirect !== url.origin + url.pathname || q.get('state') !== p.state) return false;
    this.pending = undefined;
    const code = q.get('code');
    const client = q.get('client_id') ?? this.current?.client;
    if (q.has('error') || !code || !client || client === 'dynamic_agent_client' || (this.current && this.current.client !== client)) return false;
    const previous = this.current;
    const t = await exchange({ grant_type: 'authorization_code', client_id: client, code,
      redirect_uri: p.redirect, code_verifier: p.verifier });
    if (!t.id_token) return false;
    const { payload } = await jwtVerify(t.id_token, keys, { issuer, audience: client,
      algorithms: ['RS256'], requiredClaims: ['sub', 'exp', 'nonce'] });
    if (!payload.sub?.trim() || payload.nonce !== p.nonce || (previous && previous.subject !== payload.sub)
      || previous !== this.current || this.pending) return false;
    this.save({ client, subject: payload.sub, email: typeof payload.email === 'string' ? payload.email : undefined,
      access: t.access_token, refresh: t.refresh_token, expires: Date.now() + t.expires_in * 1000 });
    this.onConnectionChange?.();
    return true;
  }

  async access() {
    const p = this.current;
    if (!p) throw new CodexApiError(401, 'Connect ChatGPT in Add Account first.');
    if (p.expires > Date.now() + 60000) return p.access;
    this.refreshing ??= exchange({ grant_type: 'refresh_token', client_id: p.client, refresh_token: p.refresh })
      .then(t => {
        if (this.current !== p) throw new Error('Connection changed');
        this.save({ ...p, access: t.access_token, refresh: t.refresh_token, expires: Date.now() + t.expires_in * 1000 });
        return t.access_token;
      }).catch(() => { throw new CodexApiError(401, 'Reconnect ChatGPT in Add Account.'); })
      .finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  async disconnect() {
    this.pending = undefined;
    await this.refreshing?.catch(() => undefined);
    const p = this.current;
    if (!p) return true;
    this.save();
    this.onConnectionChange?.();
    return fetch(`${issuer}/api/accounts/oauth/revoke`, { method: 'POST', redirect: 'error',
      body: new URLSearchParams({ token: p.refresh, token_type_hint: 'refresh_token', client_id: p.client }),
      signal: AbortSignal.timeout(8000) }).then(r => r.ok, () => false);
  }
}
