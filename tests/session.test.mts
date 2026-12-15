// Tests for cookie sessions (functions/_shared/session.ts): the sign-in flow against a fake
// identity provider, CSRF protection, replay, and sign-out. Run with: npm run test:security
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { authGuard, type Env } from '../functions/_shared/helpers';
import { handleLogin, handleCallback, handleSession, handleLogout, handleLogoutContinue } from '../functions/_shared/session';

class FakeKV {
  data = new Map<string, string>();
  async get(key: string, type?: string) {
    const v = this.data.get(key) ?? null;
    return type === 'json' && v !== null ? JSON.parse(v) : v;
  }
  async put(key: string, value: string) { this.data.set(key, value); }
  async delete(key: string) { this.data.delete(key); }
}

const b64url = (input: ArrayBuffer | string) =>
  Buffer.from(typeof input === 'string' ? input : new Uint8Array(input)).toString('base64url');
const AUTHORITY = 'https://idp.example.com';
const CLIENT_ID = 'client-123';
const ORIGIN = 'https://app.example';
const REDIRECT = `${ORIGIN}/`;

const keyPair = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true, ['sign', 'verify'],
);
const publicJwk = { ...(await crypto.subtle.exportKey('jwk', keyPair.publicKey)), kid: 'k1', use: 'sig', alg: 'RS256' };

async function idToken(claims: Record<string, unknown>) {
  const body = `${b64url(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' }))}.${b64url(JSON.stringify(claims))}`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keyPair.privateKey, new TextEncoder().encode(body));
  return `${body}.${b64url(sig)}`;
}

// ---- fake identity provider ----
const codes = new Map<string, { nonce: string; challenge: string }>();
let tokenOverrides: Record<string, unknown> = {};
const now = () => Math.floor(Date.now() / 1000);
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  if (init?.redirect === 'error') throw new TypeError('redirect: error needs a compatibility flag on Workers');
  const url = String(input);
  if (url.endsWith('/.well-known/openid-configuration')) {
    return Response.json({
      issuer: AUTHORITY, jwks_uri: `${AUTHORITY}/keys`, authorization_endpoint: `${AUTHORITY}/authorize`,
      token_endpoint: `${AUTHORITY}/token`, end_session_endpoint: `${AUTHORITY}/logout`,
    });
  }
  if (url === `${AUTHORITY}/keys`) return Response.json({ keys: [publicJwk] });
  if (url === `${AUTHORITY}/token`) {
    const f = new URLSearchParams(String(init?.body));
    const c = codes.get(f.get('code') ?? '');
    codes.delete(f.get('code') ?? '');
    if (!c) return Response.json({ error: 'invalid_grant' }, { status: 400 });
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(f.get('code_verifier') ?? ''));
    if (b64url(digest) !== c.challenge) return Response.json({ error: 'pkce' }, { status: 400 });
    return Response.json({
      access_token: 'opaque',
      id_token: await idToken({
        iss: AUTHORITY, aud: CLIENT_ID, sub: 'user-1', exp: now() + 3600, nonce: c.nonce,
        name: 'Test User', email: 't@example.com', role: 'admin', ...tokenOverrides,
      }),
    });
  }
  return new Response('not found', { status: 404 });
}) as typeof fetch;

// ---- helpers ----
function makeEnv(sessionAuth = true) {
  const kv = new FakeKV();
  kv.data.set('settings', JSON.stringify({
    auth: { enabled: true, authority: AUTHORITY, clientId: CLIENT_ID, redirectUri: REDIRECT, scopes: ['openid'], adminRoleClaim: 'role', adminRoleValue: 'admin', sessionAuth },
  }));
  return { env: { RESUME_KV: kv as unknown as KVNamespace } as Env, kv };
}

class Browser {
  jar = new Map<string, string>();
  take(res: Response) {
    for (const line of res.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(';').map((s) => s.trim());
      const [name, value] = [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)];
      // What a real browser does: it silently drops cookies that break their prefix rules.
      if (name.startsWith('__Host-') && (!attrs.includes('Path=/') || !attrs.includes('Secure') || attrs.some((a) => /^domain=/i.test(a)))) continue;
      if (name.startsWith('__Secure-') && !attrs.includes('Secure')) continue;
      if (attrs.some((a) => a.toLowerCase() === 'max-age=0') || value === '') this.jar.delete(name);
      else {
        this.jar.set(name, value);
        assert.ok(attrs.includes('HttpOnly') && attrs.includes('Secure') && attrs.includes('SameSite=Lax'), `cookie flags: ${line}`);
      }
    }
  }
  req(path: string, init: { method?: string; body?: unknown; origin?: string | null; headers?: Record<string, string> } = {}) {
    const headers: Record<string, string> = { ...(init.headers ?? {}) };
    if (this.jar.size) headers.Cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');
    if (init.origin !== null && init.method && init.method !== 'GET') headers.Origin = init.origin ?? ORIGIN;
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';
    return new Request(`${ORIGIN}${path}`, { method: init.method ?? 'GET', headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
  }
}

/** Runs login up to the point where the provider would redirect back: returns code and state. */
async function startLogin(b: Browser, env: Env) {
  const res = await handleLogin(b.req('/api/auth/login', { method: 'POST', body: {} }), env);
  assert.equal(res.status, 200);
  b.take(res);
  const url = new URL(((await res.json()) as { data: { url: string } }).data.url);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  const code = crypto.randomUUID();
  codes.set(code, { nonce: url.searchParams.get('nonce')!, challenge: url.searchParams.get('code_challenge')! });
  return { code, state: url.searchParams.get('state')! };
}
const callback = (b: Browser, env: Env, code: string, state: string, origin?: string | null) =>
  handleCallback(b.req('/api/auth/callback', { method: 'POST', body: { code, state }, origin }), env);

// ---- tests ----

test('session: sign in, use the session, sign out; the browser never gets a token', async () => {
  const { env } = makeEnv();
  const b = new Browser();
  const { code, state } = await startLogin(b, env);
  const res = await callback(b, env, code, state);
  assert.equal(res.status, 200);
  const text = await res.clone().text();
  assert.ok(!text.includes('eyJ'), 'no JWT in the response body');
  b.take(res);
  assert.ok([...b.jar.keys()].some((k) => k.includes('rb_session')));
  assert.ok(![...b.jar.keys()].some((k) => k.includes('rb_flow')), 'flow cookie is cleared');

  const ctx = await authGuard(b.req('/api/resume'), env);
  assert.ok(ctx && !(ctx instanceof Response) && ctx.isAdmin === true, 'cookie authenticates, admin role read from the token');

  const info = (await (await handleSession(b.req('/api/auth/session'), env)).json()) as { data: { authenticated: boolean; user: { name: string } } };
  assert.equal(info.data.authenticated, true);
  assert.equal(info.data.user.name, 'Test User');

  const lo = await handleLogout(b.req('/api/auth/logout', { method: 'POST', body: {} }), env);
  const loText = await lo.clone().text();
  assert.ok(!loText.includes('eyJ'), 'the sign-out link does not carry the ID token');
  const cookiesBefore = new Map(b.jar);
  b.take(lo);
  const after = await authGuard(b.req('/api/resume'), env);
  assert.equal(after instanceof Response ? after.status : 0, 401);
  // A copy of the old cookie (stolen earlier) is dead too: the session is gone server-side.
  const stolen = new Browser();
  stolen.jar = cookiesBefore;
  const replay = await authGuard(stolen.req('/api/resume'), env);
  assert.equal(replay instanceof Response ? replay.status : 0, 401);

  // The sign-out link redirects once, with the hint added on the server side only.
  const link = ((JSON.parse(loText) as { data: { logoutUrl: string } }).data.logoutUrl);
  const go = await handleLogoutContinue(new Request(`${ORIGIN}${link}`), env);
  assert.equal(go.status, 302);
  assert.match(go.headers.get('Location')!, /^https:\/\/idp\.example\.com\/logout\?.*id_token_hint=/);
  const again = await handleLogoutContinue(new Request(`${ORIGIN}${link}`), env);
  assert.equal(again.headers.get('Location'), '/');
});

test('session: state-changing requests with the cookie must come from this origin', async () => {
  const { env } = makeEnv();
  const b = new Browser();
  const { code, state } = await startLogin(b, env);
  b.take(await callback(b, env, code, state));
  const status = async (r: Request) => { const x = await authGuard(r, env); return x instanceof Response ? x.status : 200; };
  assert.equal(await status(b.req('/api/resume', { method: 'PUT', body: {} })), 200);
  assert.equal(await status(b.req('/api/resume', { method: 'PUT', body: {}, origin: 'https://evil.example' })), 403);
  assert.equal(await status(b.req('/api/resume', { method: 'PUT', body: {}, origin: null })), 403);
  assert.equal(await status(b.req('/api/resume', { method: 'DELETE', origin: 'https://evil.example' })), 403);
  assert.equal(await status(b.req('/api/resume')), 200, 'reads are fine');
});

test('session: login and callback refuse cross-site requests', async () => {
  const { env } = makeEnv();
  const b = new Browser();
  assert.equal((await handleLogin(b.req('/api/auth/login', { method: 'POST', body: {}, origin: 'https://evil.example' }), env)).status, 403);
  const { code, state } = await startLogin(b, env);
  assert.equal((await callback(b, env, code, state, 'https://evil.example')).status, 403);
  assert.equal((await callback(b, env, code, state, null)).status, 403);
});

test('session: an authorization code pushed into another browser is refused', async () => {
  const { env } = makeEnv();
  const victim = new Browser();
  const { code, state } = await startLogin(victim, env);
  const attacker = new Browser(); // never started a flow: no flow cookie
  assert.equal((await callback(attacker, env, code, state)).status, 400);
  assert.equal(attacker.jar.size, 0);
});

test('session: a flow works once; replaying the code and state fails', async () => {
  const { env } = makeEnv();
  const b = new Browser();
  const { code, state } = await startLogin(b, env);
  const keep = new Map(b.jar);
  assert.equal((await callback(b, env, code, state)).status, 200);
  const replayer = new Browser();
  replayer.jar = keep; // even with the flow cookie still in hand
  assert.equal((await callback(replayer, env, code, state)).status, 400);
});

test('session: tokens with a wrong nonce, audience or no expiry never create a session', async () => {
  for (const override of [{ nonce: 'attacker' }, { aud: 'other-client' }, { exp: undefined }, { iss: 'https://evil.example' }, { sub: undefined }]) {
    tokenOverrides = override;
    const { env } = makeEnv();
    const b = new Browser();
    const { code, state } = await startLogin(b, env);
    const res = await callback(b, env, code, state);
    b.take(res);
    assert.equal(res.status, 400, JSON.stringify(override));
    assert.ok(![...b.jar.keys()].some((k) => k.includes('rb_session')), `no session for ${JSON.stringify(override)}`);
  }
  tokenOverrides = {};
});

test('session: with cookie sessions on, a bearer token is not a credential', async () => {
  const { env } = makeEnv(true);
  const token = await idToken({ iss: AUTHORITY, aud: CLIENT_ID, sub: 'user-1', exp: now() + 600 });
  const r = await authGuard(new Request(`${ORIGIN}/api/resume`, { headers: { Authorization: `Bearer ${token}` } }), env);
  assert.equal(r instanceof Response ? r.status : 0, 401);
  // ...while the legacy mode (flag off) still accepts it, so the switch can be rolled back.
  const { env: legacy } = makeEnv(false);
  const ok = await authGuard(new Request(`${ORIGIN}/api/resume`, { headers: { Authorization: `Bearer ${token}` } }), legacy);
  assert.ok(ok && !(ok instanceof Response));
});

test('session: login is refused when cookie sessions are off', async () => {
  const { env } = makeEnv(false);
  const res = await handleLogin(new Browser().req('/api/auth/login', { method: 'POST', body: {} }), env);
  assert.equal(res.status, 400);
});

test('session: a made-up or oversized session cookie is refused', async () => {
  const { env } = makeEnv();
  for (const value of ['AAAA', 'x'.repeat(500)]) {
    const r = await authGuard(new Request(`${ORIGIN}/api/resume`, { headers: { Cookie: `__Host-rb_session=${value}` } }), env);
    assert.equal(r instanceof Response ? r.status : 0, 401);
  }
});
