// Security tests for the shared API helpers (functions/_shared/helpers.ts).
// Run with: npm run test:security. Kept outside functions/ so Pages never treats it as a route.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { authGuard, isPrivateHost, assertSafeUrl, sniffImageType, readJsonBody, HttpError, rateLimit, type Env } from '../functions/_shared/helpers';

// ---- fakes ----

class FakeKV {
  data = new Map<string, string>();
  failReads = false;
  async get(key: string) {
    if (this.failReads) throw new Error('KV unavailable');
    return this.data.get(key) ?? null;
  }
  async put(key: string, value: string) {
    this.data.set(key, value);
  }
  async delete(key: string) {
    this.data.delete(key);
  }
}

const b64url = (input: ArrayBuffer | string) =>
  Buffer.from(typeof input === 'string' ? input : new Uint8Array(input)).toString('base64url');

const AUTHORITY = 'https://idp.example.com';
const CLIENT_ID = 'client-123';

const keyPair = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true,
  ['sign', 'verify'],
);
const otherKeyPair = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true,
  ['sign', 'verify'],
);
const publicJwk = { ...(await crypto.subtle.exportKey('jwk', keyPair.publicKey)), kid: 'k1', use: 'sig', alg: 'RS256' };

async function makeToken(
  claims: Record<string, unknown>,
  opts: { alg?: string; kid?: string; signWith?: CryptoKeyPair } = {},
) {
  const header = { alg: opts.alg ?? 'RS256', kid: opts.kid ?? 'k1', typ: 'JWT' };
  const body = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  const sig = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    (opts.signWith ?? keyPair).privateKey,
    new TextEncoder().encode(body),
  );
  return `${body}.${b64url(sig)}`;
}

const now = () => Math.floor(Date.now() / 1000);
const goodClaims = () => ({ iss: AUTHORITY, aud: CLIENT_ID, sub: 'user-1', exp: now() + 600 });

let discoveryIssuer = AUTHORITY;
let fetchCalls = 0;
let discoveryRedirects = false;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  fetchCalls++;
  // Cloudflare Workers reject redirect: 'error' unless a compatibility flag is set, which
  // production does not set. Mirror that so such a call cannot slip through the tests again.
  if (init?.redirect === 'error') {
    throw new TypeError('Invalid redirect value. Use "follow" or "manual". To use "error", enable the fetch_redirect_error compatibility flag.');
  }
  const url = String(input);
  if (discoveryRedirects) return new Response(null, { status: 302, headers: { Location: 'http://169.254.169.254/' } });
  if (url.endsWith('/.well-known/openid-configuration')) {
    return Response.json({
      issuer: discoveryIssuer,
      jwks_uri: `${AUTHORITY}/keys`,
      authorization_endpoint: `${AUTHORITY}/authorize`,
      token_endpoint: `${AUTHORITY}/token`,
    });
  }
  if (url === `${AUTHORITY}/keys`) return Response.json({ keys: [publicJwk] });
  return new Response('not found', { status: 404 });
}) as typeof fetch;

function env(kv: FakeKV): Env {
  return { RESUME_KV: kv as unknown as KVNamespace };
}
const authSettings = JSON.stringify({ auth: { enabled: true, authority: AUTHORITY, clientId: CLIENT_ID } });
const req = (token?: string) =>
  new Request('https://app.example/api/resume', { headers: token ? { Authorization: `Bearer ${token}` } : {} });
const status = (r: unknown) => (r instanceof Response ? r.status : 0);

// ---- fail closed ----

test('auth guard: a storage error does not turn authentication off', async () => {
  const kv = new FakeKV();
  kv.failReads = true;
  assert.equal(status(await authGuard(req(), env(kv))), 503);
});

test('auth guard: corrupt settings do not turn authentication off', async () => {
  const kv = new FakeKV();
  kv.data.set('settings', '{not json');
  assert.equal(status(await authGuard(req(), env(kv))), 503);
});

test('auth guard: missing settings on a deployed instance refuse everyone', async () => {
  const kv = new FakeKV();
  kv.data.set('public:config', '{"theme":"default"}');
  assert.equal(status(await authGuard(req(), env(kv))), 503);
});

test('auth guard: a brand-new instance (nothing stored) is open for first setup', async () => {
  assert.equal(await authGuard(req(), env(new FakeKV())), null);
});

test('auth guard: auth disabled in settings is open', async () => {
  const kv = new FakeKV();
  kv.data.set('settings', JSON.stringify({ auth: { enabled: false } }));
  assert.equal(await authGuard(req(), env(kv)), null);
});

// ---- token checks ----

function withAuth() {
  const kv = new FakeKV();
  kv.data.set('settings', authSettings);
  return env(kv);
}

test('token: a valid token is accepted and mapped to a user id', async () => {
  const result = await authGuard(req(await makeToken(goodClaims())), withAuth());
  assert.ok(result && !(result instanceof Response));
  assert.match(result.userId, /^[a-f0-9]{64}$/);
});

test('token: no Authorization header is refused', async () => {
  assert.equal(status(await authGuard(req(), withAuth())), 401);
});

test('token: missing exp is refused (it would never expire)', async () => {
  const { exp: _exp, ...claims } = goodClaims();
  assert.equal(status(await authGuard(req(await makeToken(claims)), withAuth())), 401);
});

test('token: expired is refused', async () => {
  assert.equal(status(await authGuard(req(await makeToken({ ...goodClaims(), exp: now() - 3600 })), withAuth())), 401);
});

test('token: not-yet-valid (nbf in the future) is refused', async () => {
  assert.equal(status(await authGuard(req(await makeToken({ ...goodClaims(), nbf: now() + 3600 })), withAuth())), 401);
});

test('token: missing audience is refused', async () => {
  const { aud: _aud, ...claims } = goodClaims();
  assert.equal(status(await authGuard(req(await makeToken(claims)), withAuth())), 401);
});

test('token: audience for another client is refused', async () => {
  assert.equal(status(await authGuard(req(await makeToken({ ...goodClaims(), aud: 'someone-else' })), withAuth())), 401);
});

test('token: wrong issuer is refused', async () => {
  assert.equal(status(await authGuard(req(await makeToken({ ...goodClaims(), iss: 'https://evil.example' })), withAuth())), 401);
});

test('token: missing sub is refused', async () => {
  const { sub: _sub, ...claims } = goodClaims();
  assert.equal(status(await authGuard(req(await makeToken(claims)), withAuth())), 401);
});

test('token: signed with a different key is refused', async () => {
  assert.equal(status(await authGuard(req(await makeToken(goodClaims(), { signWith: otherKeyPair })), withAuth())), 401);
});

test('token: alg "none" and HMAC algorithms are refused', async () => {
  const none = `${b64url(JSON.stringify({ alg: 'none' }))}.${b64url(JSON.stringify(goodClaims()))}.`;
  assert.equal(status(await authGuard(req(none), withAuth())), 401);
  const hs = `${b64url(JSON.stringify({ alg: 'HS256', kid: 'k1' }))}.${b64url(JSON.stringify(goodClaims()))}.${b64url('x')}`;
  assert.equal(status(await authGuard(req(hs), withAuth())), 401);
});

test('token: a discovery document for a different issuer is not trusted', async () => {
  discoveryIssuer = 'https://evil.example';
  try {
    // distinct authority so nothing cached from the other tests is reused
    const kv = new FakeKV();
    kv.data.set('settings', JSON.stringify({ auth: { enabled: true, authority: `${AUTHORITY}/other`, clientId: CLIENT_ID } }));
    const token = await makeToken({ ...goodClaims(), iss: `${AUTHORITY}/other` });
    assert.equal(status(await authGuard(req(token), env(kv))), 401);
  } finally {
    discoveryIssuer = AUTHORITY;
  }
});

test('token: a redirect from the identity provider is refused, not followed', async () => {
  const kv = new FakeKV();
  await kv.put('settings', authSettings);
  discoveryRedirects = true;
  try {
    // A fresh authority string so nothing cached from earlier tests is used.
    const settings = JSON.stringify({ auth: { enabled: true, authority: 'https://redirecting.example', clientId: CLIENT_ID } });
    await kv.put('settings', settings);
    const token = await makeToken({ ...goodClaims(), iss: 'https://redirecting.example' });
    assert.equal(status(await authGuard(req(token), env(kv))), 401);
  } finally {
    discoveryRedirects = false;
  }
});

test('token: signing keys are cached, not fetched on every request', async () => {
  const token = await makeToken(goodClaims());
  await authGuard(req(token), withAuth());
  const before = fetchCalls;
  for (let i = 0; i < 5; i++) await authGuard(req(token), withAuth());
  assert.equal(fetchCalls, before, 'no further requests to the identity provider');
});

test('token: garbage tokens with a public issuer and client id cannot cause outbound requests', async () => {
  const before = fetchCalls;
  const forged = await makeToken(goodClaims(), { kid: 'unknown-key', signWith: otherKeyPair });
  for (let i = 0; i < 5; i++) assert.equal(status(await authGuard(req(forged), withAuth())), 401);
  assert.ok(fetchCalls - before <= 2, `at most one rate-limited refresh, saw ${fetchCalls - before}`);
});

// ---- SSRF guard ----

test('SSRF: private, loopback, link-local and metadata hosts are blocked', () => {
  const blocked = [
    'localhost', 'foo.localhost', 'printer.local', 'db.internal', '127.0.0.1', '127.1.2.3', '0.0.0.0', '10.0.0.5',
    '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '224.0.0.1', '255.255.255.255',
    '[::1]', '[::]', '[fd00::1]', '[fe80::1]', '[ff02::1]', '[::ffff:127.0.0.1]', '[::ffff:7f00:1]', '[::ffff:10.1.2.3]',
  ];
  for (const host of blocked) assert.equal(isPrivateHost(host), true, host);
});

test('SSRF: public hosts are allowed', () => {
  for (const host of ['example.com', 'auth.proxy.sovereigncyber.eu', '8.8.8.8', '172.32.0.1', '[2606:4700::1111]']) {
    assert.equal(isPrivateHost(host), false, host);
  }
});

test('SSRF: only https URLs without credentials are accepted', () => {
  assert.doesNotThrow(() => assertSafeUrl('https://idp.example.com/path'));
  assert.throws(() => assertSafeUrl('http://idp.example.com'));
  assert.throws(() => assertSafeUrl('https://user:pw@idp.example.com'));
  assert.throws(() => assertSafeUrl('https://169.254.169.254/latest/meta-data'));
  assert.throws(() => assertSafeUrl('https://[::1]/'));
  assert.throws(() => assertSafeUrl('https://2130706433/')); // decimal IPv4, normalised by URL to 127.0.0.1
  assert.throws(() => assertSafeUrl('not a url'));
});

// ---- uploads ----

test('uploads: the file type comes from the bytes', () => {
  const bytes = (...b: number[]) => new Uint8Array([...b, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(sniffImageType(bytes(0xff, 0xd8, 0xff, 0xe0)), 'image/jpeg');
  assert.equal(sniffImageType(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)), 'image/png');
  assert.equal(sniffImageType(new TextEncoder().encode('GIF89a......')), 'image/gif');
  assert.equal(sniffImageType(new TextEncoder().encode('RIFF....WEBPVP8 ')), 'image/webp');
  assert.equal(sniffImageType(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">')), null);
  assert.equal(sniffImageType(new TextEncoder().encode('<html><script>alert(1)</script>')), null);
  assert.equal(sniffImageType(new Uint8Array()), null);
});

// ---- request bodies and rate limit ----

test('body: oversized and malformed JSON bodies are rejected', async () => {
  const big = new Request('https://x/api', { method: 'PUT', body: JSON.stringify({ a: 'x'.repeat(2000) }) });
  await assert.rejects(readJsonBody(big, 1000), (e: unknown) => e instanceof HttpError && e.status === 413);
  const bad = new Request('https://x/api', { method: 'PUT', body: '{nope' });
  await assert.rejects(readJsonBody(bad, 1000), (e: unknown) => e instanceof HttpError && e.status === 400);
  const ok = new Request('https://x/api', { method: 'PUT', body: '{"a":1}' });
  assert.deepEqual(await readJsonBody(ok, 1000), { a: 1 });
});

test('rate limit: allows up to the limit, then answers 429', async () => {
  const e = env(new FakeKV());
  const r = new Request('https://x/api');
  for (let i = 0; i < 3; i++) assert.equal(await rateLimit(e, r, 'test', 'u1', 3, 60), null);
  assert.equal(status(await rateLimit(e, r, 'test', 'u1', 3, 60)), 429);
  assert.equal(await rateLimit(e, r, 'test', 'u2', 3, 60), null, 'another user is unaffected');
});
