// Cookie sessions. The API signs people in itself (OpenID Connect authorization code flow with
// PKCE), checks the ID token once, and from then on the browser only holds an opaque, HttpOnly
// session cookie. No token ever reaches JavaScript, so a script injected into the page cannot
// steal a credential, and signing out really ends the session on the server.
import {
  type Env, type AppSettings, type AuthContext,
  err, ok, loadDiscovery, verifyJwtClaims, isAdminFromClaims, subToUserId,
  readJsonBody, isPlainObject, rateLimit, errorResponse, assertSafeUrl,
} from './helpers';

const MAX_SESSION_SECONDS = 8 * 3600;
const FLOW_SECONDS = 600;
const SESSION_PREFIX = 'session:';
const FLOW_PREFIX = 'authflow:';
const LOGOUT_PREFIX = 'logout:';
const TOKEN_TIMEOUT_MS = 10_000;

interface StoredSession {
  userId: string;
  isAdmin: boolean;
  name?: string;
  email?: string;
  /** Kept server-side only, to tell the identity provider which session to end on sign-out. */
  idToken?: string;
  expiresAt: number;
}

interface StoredFlow {
  verifier: string;
  nonce: string;
}

// ---- small helpers ----

function randomToken(bytes = 32): string {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  let s = '';
  for (const b of a) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

async function sha256Hex(text: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(d)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Base64Url(text: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  let s = '';
  for (const b of new Uint8Array(d)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

function getCookie(request: Request, name: string): string | null {
  const header = request.headers.get('Cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

/**
 * Cookie names. On https they carry a prefix browsers enforce: `__Host-` pins a cookie to this exact
 * host and REQUIRES Path=/ (a `__Host-` cookie with any other path is silently dropped), `__Secure-`
 * only requires the Secure flag. The session cookie lives on `/`; the short-lived sign-in flow
 * cookie is limited to `/api/auth`, so it must use `__Secure-`.
 */
function cookieName(request: Request, base: string): string {
  if (new URL(request.url).protocol !== 'https:') return base;
  return base === 'rb_session' ? `__Host-${base}` : `__Secure-${base}`;
}

function cookieHeader(request: Request, base: string, value: string, maxAge: number, path = '/'): string {
  return `${cookieName(request, base)}=${value}; Path=${path}; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

/**
 * Browsers attach cookies to cross-site requests, so every state-changing request that rides on a
 * cookie must come from this very origin (SameSite=Lax already blocks most, this closes the rest).
 */
export function isSameOrigin(request: Request): boolean {
  const origin = request.headers.get('Origin');
  return origin !== null && origin === new URL(request.url).origin;
}

async function loadSettings(env: Env): Promise<AppSettings> {
  const raw = await env.RESUME_KV.get('settings');
  if (!raw) throw new Error('no settings');
  return JSON.parse(raw) as AppSettings;
}

function sessionAuthSettings(settings: AppSettings): AppSettings['auth'] | null {
  const a = settings.auth;
  return a?.enabled && a.sessionAuth && a.authority && a.clientId && a.redirectUri ? a : null;
}

const allowLocal = (env: Env) => env.ALLOW_LOCAL_IDP === 'true';

// ---- used by authGuard ----

/**
 * The signed-in user behind the session cookie, a Response when the request must be refused,
 * or null when there is no (valid) session cookie.
 */
export async function sessionContext(request: Request, env: Env): Promise<AuthContext | Response | null> {
  const id = getCookie(request, cookieName(request, 'rb_session'));
  if (!id || id.length > 100) return null;

  let stored: StoredSession | null;
  try {
    stored = await env.RESUME_KV.get<StoredSession>(SESSION_PREFIX + (await sha256Hex(id)), 'json');
  } catch {
    return err('Service temporarily unavailable', 503);
  }
  if (!stored || typeof stored.userId !== 'string' || stored.expiresAt * 1000 < Date.now()) return null;

  const method = request.method;
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS' && !isSameOrigin(request)) {
    return err('Cross-site request refused', 403);
  }
  return { userId: stored.userId, isAdmin: stored.isAdmin === true };
}

// ---- POST /api/auth/login ----

export async function handleLogin(request: Request, env: Env): Promise<Response> {
  if (!isSameOrigin(request)) return err('Cross-site request refused', 403);
  const limited = await rateLimit(env, request, 'auth-login', undefined, 60, 3600);
  if (limited) return limited;

  let auth: AppSettings['auth'] | null;
  try {
    auth = sessionAuthSettings(await loadSettings(env));
  } catch {
    return err('Service temporarily unavailable', 503);
  }
  if (!auth) return err('Cookie sessions are not enabled', 400);

  try {
    const { authorization_endpoint } = await loadDiscovery(auth.authority, allowLocal(env));
    const state = randomToken();
    const nonce = randomToken();
    const verifier = randomToken();
    const challenge = await sha256Base64Url(verifier);

    const flow: StoredFlow = { verifier, nonce };
    await env.RESUME_KV.put(FLOW_PREFIX + (await sha256Hex(state)), JSON.stringify(flow), { expirationTtl: FLOW_SECONDS });

    const params = new URLSearchParams({
      response_type: 'code',
      client_id: auth.clientId,
      redirect_uri: auth.redirectUri,
      scope: auth.scopes.join(' '),
      state,
      nonce,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    const res = ok({ url: `${authorization_endpoint}?${params}` });
    // Ties the flow to this browser: someone else's authorization code cannot be pushed into it.
    res.headers.append('Set-Cookie', cookieHeader(request, 'rb_flow', state, FLOW_SECONDS, '/api/auth'));
    return res;
  } catch (e) {
    return errorResponse(e, 'Could not start sign-in');
  }
}

// ---- POST /api/auth/callback ----

export async function handleCallback(request: Request, env: Env): Promise<Response> {
  if (!isSameOrigin(request)) return err('Cross-site request refused', 403);
  const limited = await rateLimit(env, request, 'auth-callback', undefined, 60, 3600);
  if (limited) return limited;

  const fail = (message = 'Sign-in failed. Please try again.', status = 400) => {
    const res = err(message, status);
    res.headers.append('Set-Cookie', cookieHeader(request, 'rb_flow', '', 0, '/api/auth'));
    return res;
  };

  let body: unknown;
  try {
    body = await readJsonBody(request, 4096);
  } catch (e) {
    return errorResponse(e, 'Invalid request');
  }
  if (!isPlainObject(body) || typeof body.code !== 'string' || typeof body.state !== 'string') return fail();
  const { code, state } = body as { code: string; state: string };
  if (!code || code.length > 2048 || !state || state.length > 200) return fail();

  const flowCookie = getCookie(request, cookieName(request, 'rb_flow'));
  if (!flowCookie || flowCookie !== state) return fail('Sign-in failed: this sign-in was not started in this browser.');

  let auth: AppSettings['auth'] | null;
  let flow: StoredFlow | null;
  const flowKey = FLOW_PREFIX + (await sha256Hex(state));
  try {
    auth = sessionAuthSettings(await loadSettings(env));
    flow = await env.RESUME_KV.get<StoredFlow>(flowKey, 'json');
    if (flow) await env.RESUME_KV.delete(flowKey); // a flow is good for one attempt
  } catch {
    return err('Service temporarily unavailable', 503);
  }
  if (!auth) return err('Cookie sessions are not enabled', 400);
  if (!flow) return fail('Sign-in expired. Please try again.');

  try {
    const local = allowLocal(env);
    const { token_endpoint } = await loadDiscovery(auth.authority, local);
    assertSafeUrl(token_endpoint, local);
    const tokenRes = await fetch(token_endpoint, {
      method: 'POST',
      redirect: 'manual', // never follow (Workers reject 'error' without a compatibility flag)
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: auth.clientId,
        code,
        redirect_uri: auth.redirectUri,
        code_verifier: flow.verifier,
      }).toString(),
    });
    if (!tokenRes.ok || (tokenRes.status >= 300 && tokenRes.status < 400)) return fail();
    const tokens = (await tokenRes.json()) as { id_token?: unknown };
    if (typeof tokens.id_token !== 'string') return fail();

    const claims = await verifyJwtClaims(tokens.id_token, auth.authority, auth.clientId, { nonce: flow.nonce, allowLocal: local });
    if (!claims || !claims.sub) return fail();

    const now = Math.floor(Date.now() / 1000);
    const ttl = Math.max(60, Math.min(MAX_SESSION_SECONDS, (claims.exp ?? now) - now));
    const session: StoredSession = {
      userId: await subToUserId(claims.sub),
      isAdmin: isAdminFromClaims(claims, auth, env),
      name: typeof claims.name === 'string' ? claims.name.slice(0, 200)
        : typeof claims.preferred_username === 'string' ? claims.preferred_username.slice(0, 200) : undefined,
      email: typeof claims.email === 'string' ? claims.email.slice(0, 200) : undefined,
      idToken: tokens.id_token,
      expiresAt: now + ttl,
    };
    const sessionId = randomToken(32);
    await env.RESUME_KV.put(SESSION_PREFIX + (await sha256Hex(sessionId)), JSON.stringify(session), { expirationTtl: ttl });

    const res = ok({ authenticated: true, user: { name: session.name, email: session.email }, isAdmin: session.isAdmin });
    res.headers.append('Set-Cookie', cookieHeader(request, 'rb_session', sessionId, ttl));
    res.headers.append('Set-Cookie', cookieHeader(request, 'rb_flow', '', 0, '/api/auth'));
    return res;
  } catch {
    return fail();
  }
}

// ---- GET /api/auth/session ----

export async function handleSession(request: Request, env: Env): Promise<Response> {
  const id = getCookie(request, cookieName(request, 'rb_session'));
  if (id && id.length <= 100) {
    try {
      const s = await env.RESUME_KV.get<StoredSession>(SESSION_PREFIX + (await sha256Hex(id)), 'json');
      if (s && s.expiresAt * 1000 > Date.now()) {
        return ok({ authenticated: true, user: { name: s.name, email: s.email }, isAdmin: s.isAdmin === true });
      }
    } catch {
      return err('Service temporarily unavailable', 503);
    }
  }
  return ok({ authenticated: false });
}

// ---- POST /api/auth/logout ----

export async function handleLogout(request: Request, env: Env): Promise<Response> {
  if (!isSameOrigin(request)) return err('Cross-site request refused', 403);
  const id = getCookie(request, cookieName(request, 'rb_session'));
  let logoutUrl: string | null = null;
  if (id && id.length <= 100) {
    const key = SESSION_PREFIX + (await sha256Hex(id));
    try {
      const s = await env.RESUME_KV.get<StoredSession>(key, 'json');
      await env.RESUME_KV.delete(key);
      const auth = sessionAuthSettings(await loadSettings(env));
      if (auth) {
        const { end_session_endpoint } = await loadDiscovery(auth.authority, allowLocal(env));
        if (end_session_endpoint) {
          const params = new URLSearchParams({ client_id: auth.clientId, post_logout_redirect_uri: auth.redirectUri });
          if (s?.idToken) params.set('id_token_hint', s.idToken);
          // The provider's sign-out address carries the ID token as a hint. Page scripts must not
          // see it, so the browser only gets a one-time link; the server does the redirect.
          const ticket = randomToken(24);
          await env.RESUME_KV.put(LOGOUT_PREFIX + (await sha256Hex(ticket)), `${end_session_endpoint}?${params}`, { expirationTtl: 300 });
          logoutUrl = `/api/auth/logout-continue?t=${ticket}`;
        }
      }
    } catch {
      // The session is gone from the server either way; only the provider-side sign-out is skipped.
    }
  }
  const res = ok({ logoutUrl });
  res.headers.append('Set-Cookie', cookieHeader(request, 'rb_session', '', 0));
  return res;
}

// ---- GET /api/auth/logout-continue ----

/** Sends the browser on to the identity provider's sign-out page; the link works once. */
export async function handleLogoutContinue(request: Request, env: Env): Promise<Response> {
  const ticket = new URL(request.url).searchParams.get('t');
  let target: string | null = null;
  if (ticket && ticket.length <= 100) {
    const key = LOGOUT_PREFIX + (await sha256Hex(ticket));
    try {
      target = await env.RESUME_KV.get(key);
      if (target) await env.RESUME_KV.delete(key);
    } catch {
      target = null;
    }
  }
  const safe = target && (() => { try { assertSafeUrl(target, allowLocal(env)); return true; } catch { return false; } })();
  return new Response(null, {
    status: 302,
    headers: { Location: safe ? (target as string) : '/', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' },
  });
}
