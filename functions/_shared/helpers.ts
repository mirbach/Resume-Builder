import { sessionContext } from './session';

// ---- Env binding ----

export interface Env {
  RESUME_KV: KVNamespace;
  /** OIDC sub claim of the administrator. When set, only this user may modify settings. */
  ADMIN_SUB?: string;
  /**
   * Local development only ("true"): lets the identity provider be an http/loopback address so a
   * mock provider can be used in tests. Never set this on a deployed instance.
   */
  ALLOW_LOCAL_IDP?: string;
}

// ---- Response helpers ----

export function json(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      // API responses carry per-user data: never let a browser or a shared cache keep them.
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

export function ok<T>(data: T, keysConfigured?: Record<string, boolean>): Response {
  return json({ success: true, data, ...(keysConfigured ? { keysConfigured } : {}) });
}

export function err(message: string, status = 500): Response {
  return json({ success: false, error: message }, status);
}

// ---- Sanitize filenames (same logic as backend) ----

export function sanitizeFilename(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '');
}

// ---- Auth guard ----

interface AuthSettings {
  enabled: boolean;
  provider: string;
  clientId: string;
  authority: string;
  redirectUri: string;
  scopes: string[];
  adminRoleClaim?: string;
  adminRoleValue?: string;
  /** true: the API signs people in itself and keeps them in an HttpOnly cookie session. */
  sessionAuth?: boolean;
}

export interface AppSettings {
  auth: AuthSettings;
  translation: { deeplApiKey: string };
  ai: { provider: string; apiKey: string; model: string };
}

// ---- SSRF prevention ----

/** Dotted-quad IPv4 literal -> [a,b,c,d], or null when the host is not an IPv4 literal. */
function parseIPv4(host: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((n) => n <= 255) ? parts : null;
}

function isPrivateIPv4([a, b]: number[]): boolean {
  return (
    a === 0 || // "this" network
    a === 10 ||
    a === 127 || // loopback
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    (a === 169 && b === 254) || // link-local, incl. cloud metadata (169.254.169.254)
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) || // IETF protocol assignments / TEST-NET
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    a >= 224 // multicast and reserved
  );
}

/** True for hosts that must never be contacted on behalf of a request (SSRF). */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return true;
  if (host === 'localhost' || /\.(localhost|local|internal|lan|home|corp|intranet)$/.test(host)) return true;

  const v4 = parseIPv4(host);
  if (v4) return isPrivateIPv4(v4);

  if (host.includes(':')) {
    // IPv6 literal: loopback, unspecified, unique-local (fc00::/7), link-local (fe80::/10), multicast
    if (host === '::' || host === '::1') return true;
    if (/^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host) || /^ff[0-9a-f]{2}:/.test(host)) return true;
    // IPv4-mapped (::ffff:a.b.c.d or ::ffff:aabb:ccdd)
    const mapped = /^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/.exec(host);
    if (mapped) {
      if (mapped[1]) {
        const ip = parseIPv4(mapped[1]);
        return !ip || isPrivateIPv4(ip);
      }
      const hi = parseInt(mapped[2], 16);
      const lo = parseInt(mapped[3], 16);
      return isPrivateIPv4([hi >> 8, hi & 255, lo >> 8, lo & 255]);
    }
    return false;
  }
  return false;
}

/**
 * Throws unless the URL is an https URL without credentials that points at a public host.
 * allowLocal (development only, see Env.ALLOW_LOCAL_IDP) also accepts http and private hosts.
 */
export function assertSafeUrl(url: string, allowLocal = false): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('Invalid URL');
  }
  if (allowLocal) {
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('URL must use HTTP(S)');
    return;
  }
  if (parsed.protocol !== 'https:') throw new Error('URL must use HTTPS');
  if (parsed.username || parsed.password) throw new Error('URL must not contain credentials');
  if (isPrivateHost(parsed.hostname)) throw new Error('URL must not point to a private or loopback address');
}

// ---- Request body, rate limit ----

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** Reads a JSON request body, refusing anything larger than maxBytes. */
export async function readJsonBody(request: Request, maxBytes: number): Promise<unknown> {
  const declared = Number(request.headers.get('Content-Length') ?? 0);
  if (declared > maxBytes) throw new HttpError(413, 'Request body too large');
  const text = await request.text();
  if (text.length > maxBytes) throw new HttpError(413, 'Request body too large');
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Maps an error thrown while handling a request to a response (HttpError keeps its status). */
export function errorResponse(e: unknown, fallback: string): Response {
  if (e instanceof HttpError) return err(e.message, e.status);
  // Only the message is logged (never a token or a body), so `wrangler tail` shows what failed.
  console.error(fallback, e instanceof Error ? e.message : 'unknown error');
  return err(fallback);
}

/**
 * Best-effort fixed-window rate limit kept in KV. KV is eventually consistent, so this is a
 * brake against abuse (paid API keys, storage), not an exact meter. Returns a 429 Response
 * when the caller is over the limit, otherwise null.
 */
export async function rateLimit(
  env: Env,
  request: Request,
  scope: string,
  userId: string | undefined,
  limit: number,
  windowSeconds: number,
): Promise<Response | null> {
  const who = userId ?? request.headers.get('CF-Connecting-IP') ?? 'anonymous';
  const bucket = Math.floor(Date.now() / 1000 / windowSeconds);
  const key = `rl:${scope}:${who}:${bucket}`;
  try {
    const used = Number((await env.RESUME_KV.get(key)) ?? 0);
    if (used >= limit) {
      return json({ success: false, error: 'Too many requests, please try again later.' }, 429, {
        'Retry-After': String(windowSeconds),
      });
    }
    await env.RESUME_KV.put(key, String(used + 1), { expirationTtl: Math.max(60, windowSeconds * 2) });
  } catch {
    // The limiter itself failing must not take the API down.
  }
  return null;
}

// ---- Image uploads ----

export const IMAGE_MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
};

/** Identifies an image by its first bytes (never trust the browser-supplied type). */
export function sniffImageType(bytes: Uint8Array): string | null {
  const at = (i: number, ...sig: number[]) => sig.every((b, k) => bytes[i + k] === b);
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (at(0, 0x47, 0x49, 0x46, 0x38) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return 'image/gif';
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp';
  return null;
}

/** Serves a stored data URL as an image, with headers that keep it inert if opened directly. */
export function serveImage(dataUrl: string, filename: string, cacheControl: string): Response {
  const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
  if (!match || !(match[1] in IMAGE_MIME_TO_EXT)) return err('Corrupt upload data', 500);
  const binary = atob(match[2]);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Response(bytes, {
    headers: {
      'Content-Type': match[1],
      'Content-Disposition': `inline; filename="${filename}"`,
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    },
  });
}

// ---- JWT / JWKS verification (Web Crypto API — Cloudflare Workers compatible) ----

interface JwkKey {
  kty: string;
  kid?: string;
  use?: string;
  alg?: string;
  // RSA fields
  n?: string;
  e?: string;
  // EC fields
  crv?: string;
  x?: string;
  y?: string;
}

interface JwtHeader {
  alg: string;
  kid?: string;
}

interface JwtClaims {
  iss?: string;
  aud?: string | string[];
  exp?: number;
  nbf?: number;
  sub?: string;
  nonce?: string;
  [claim: string]: unknown;
}

const SUPPORTED_ALGS = ['RS256', 'RS384', 'RS512', 'ES256', 'ES384'];
const CLOCK_SKEW_SECONDS = 60;
const FETCH_TIMEOUT_MS = 5000;
const JWKS_TTL_MS = 10 * 60 * 1000;
const JWKS_REFRESH_COOLDOWN_MS = 60 * 1000;

function base64UrlDecodeToBuffer(str: string): ArrayBuffer {
  // Pad to a multiple of 4, then decode
  const padded = str.replace(/-/g, '+').replace(/_/g, '/');
  const pad = (4 - (padded.length % 4)) % 4;
  const binary = atob(padded + '='.repeat(pad));
  const buf = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) buf[i] = binary.charCodeAt(i);
  return buf.buffer;
}

function jsonDecode(b64url: string): unknown {
  return JSON.parse(new TextDecoder().decode(base64UrlDecodeToBuffer(b64url)));
}

async function importSigningKey(key: JwkKey, alg: string): Promise<CryptoKey> {
  if (alg === 'RS256' || alg === 'RS384' || alg === 'RS512') {
    if (key.kty !== 'RSA') throw new Error('Key type does not match algorithm');
    const hash = alg === 'RS256' ? 'SHA-256' : alg === 'RS384' ? 'SHA-384' : 'SHA-512';
    return crypto.subtle.importKey('jwk', key as JsonWebKey, { name: 'RSASSA-PKCS1-v1_5', hash }, false, ['verify']);
  }
  if (alg === 'ES256' || alg === 'ES384') {
    if (key.kty !== 'EC') throw new Error('Key type does not match algorithm');
    return crypto.subtle.importKey(
      'jwk',
      key as JsonWebKey,
      { name: 'ECDSA', namedCurve: alg === 'ES256' ? 'P-256' : 'P-384' },
      false,
      ['verify'],
    );
  }
  throw new Error(`Unsupported JWT algorithm: ${alg}`);
}

// The identity provider's discovery document and signing keys, kept per isolate. Without this
// every API call made two outbound requests, and a forged token (the issuer and client id are
// public) could be used to hammer the identity provider.
export interface Discovery {
  issuer: string;
  jwks_uri: string;
  authorization_endpoint: string;
  token_endpoint: string;
  end_session_endpoint?: string;
}
const discoveryCache = new Map<string, { doc: Discovery; fetchedAt: number }>();
const jwksCache = new Map<string, { keys: JwkKey[]; fetchedAt: number }>();

async function fetchJson(url: string, allowLocal: boolean): Promise<unknown> {
  assertSafeUrl(url, allowLocal);
  // Never follow a redirect: it could lead somewhere assertSafeUrl never saw. ('error' would say
  // so directly, but Workers only accept that value behind a compatibility flag; 'manual' hands
  // the 3xx back and we refuse it below.)
  const res = await fetch(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: { Accept: 'application/json' },
  });
  if (res.status >= 300 && res.status < 400) throw new Error('Unexpected redirect');
  if (!res.ok) throw new Error(`Unexpected HTTP ${res.status}`);
  return res.json();
}

/** The provider's discovery document, validated and cached for ten minutes. */
export async function loadDiscovery(authority: string, allowLocal = false): Promise<Discovery> {
  const base = authority.replace(/\/$/, '');
  const cached = discoveryCache.get(base);
  if (cached && Date.now() - cached.fetchedAt < JWKS_TTL_MS) return cached.doc;
  try {
    const raw = (await fetchJson(`${base}/.well-known/openid-configuration`, allowLocal)) as Record<string, unknown>;
    for (const field of ['issuer', 'jwks_uri', 'authorization_endpoint', 'token_endpoint']) {
      if (typeof raw[field] !== 'string') throw new Error('Bad discovery document');
    }
    // OIDC Discovery §4.3: the issuer in the document must equal the URL it was fetched from.
    if ((raw.issuer as string).replace(/\/$/, '') !== base) throw new Error('Issuer mismatch in discovery document');
    // Every endpoint the server will call or send a browser to must be safe too.
    for (const field of ['jwks_uri', 'authorization_endpoint', 'token_endpoint', 'end_session_endpoint']) {
      if (raw[field] !== undefined) assertSafeUrl(raw[field] as string, allowLocal);
    }
    const doc = raw as unknown as Discovery;
    discoveryCache.set(base, { doc, fetchedAt: Date.now() });
    return doc;
  } catch (e) {
    if (cached) return cached.doc; // provider briefly unreachable: keep serving what we know
    throw e;
  }
}

async function loadJwks(authority: string, forceRefresh: boolean, allowLocal: boolean): Promise<JwkKey[]> {
  const base = authority.replace(/\/$/, '');
  const cached = jwksCache.get(base);
  const age = cached ? Date.now() - cached.fetchedAt : Infinity;
  if (cached && !forceRefresh && age < JWKS_TTL_MS) return cached.keys;
  if (cached && forceRefresh && age < JWKS_REFRESH_COOLDOWN_MS) return cached.keys;

  try {
    const { jwks_uri } = await loadDiscovery(authority, allowLocal);
    const jwks = (await fetchJson(jwks_uri, allowLocal)) as { keys?: unknown };
    if (!Array.isArray(jwks.keys)) throw new Error('Bad JWKS document');
    const keys = jwks.keys as JwkKey[];
    jwksCache.set(base, { keys, fetchedAt: Date.now() });
    return keys;
  } catch (e) {
    if (cached) return cached.keys; // identity provider briefly unreachable: keep serving known keys
    throw e;
  }
}

export interface VerifyOptions {
  /** The nonce the login started with; when given the token must carry exactly this one. */
  nonce?: string;
  allowLocal?: boolean;
}

/**
 * Verify a JWT (signature, issuer, audience, expiry) and return its claims, or null if invalid.
 * Uses Web Crypto API (Cloudflare Workers compatible).
 */
export async function verifyJwtClaims(
  token: string,
  authority: string,
  clientId: string,
  opts: VerifyOptions = {},
): Promise<JwtClaims | null> {
  const allowLocal = opts.allowLocal === true;
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  let header: JwtHeader;
  let claims: JwtClaims;
  try {
    header = jsonDecode(parts[0]) as JwtHeader;
    claims = jsonDecode(parts[1]) as JwtClaims;
  } catch {
    return null;
  }
  if (typeof header?.alg !== 'string' || !SUPPORTED_ALGS.includes(header.alg)) return null;
  if (typeof claims !== 'object' || claims === null) return null;

  const now = Math.floor(Date.now() / 1000);
  // exp is required: a token without an expiry would be valid forever.
  if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW_SECONDS < now) return null;
  if (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || claims.nbf - CLOCK_SKEW_SECONDS > now)) return null;

  // Issuer check — iss is required (RFC 7519 §4.1.1)
  const tokenIss = (typeof claims.iss === 'string' ? claims.iss : '').replace(/\/$/, '');
  const expectedIss = authority.replace(/\/$/, '');
  if (!tokenIss || tokenIss !== expectedIss) return null;

  // Audience check — required, and must name this app (id_token: aud = clientId per OIDC).
  const aud = Array.isArray(claims.aud) ? claims.aud : typeof claims.aud === 'string' ? [claims.aud] : [];
  if (!clientId || !aud.includes(clientId)) return null;

  if (typeof claims.sub !== 'string' || !claims.sub) return null;
  if (opts.nonce !== undefined && claims.nonce !== opts.nonce) return null;

  let keys: JwkKey[];
  try {
    keys = await loadJwks(authority, false, allowLocal);
  } catch {
    return null;
  }
  const pick = (list: JwkKey[]) =>
    header.kid ? list.find((k) => k.kid === header.kid) : list.find((k) => !k.use || k.use === 'sig');
  let signingKey = pick(keys);
  if (!signingKey && header.kid) {
    // Unknown key id: the provider may have rotated its keys. Refresh once (rate limited).
    try {
      signingKey = pick(await loadJwks(authority, true, allowLocal));
    } catch {
      return null;
    }
  }
  if (!signingKey) return null;

  const alg = header.alg;
  let cryptoKey: CryptoKey;
  try {
    cryptoKey = await importSigningKey(signingKey, alg);
  } catch {
    return null;
  }

  const signatureInput = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  const signature = base64UrlDecodeToBuffer(parts[2]);

  let valid = false;
  try {
    if (alg.startsWith('RS')) {
      valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', cryptoKey, signature, signatureInput);
    } else {
      const hash = alg === 'ES256' ? 'SHA-256' : 'SHA-384';
      valid = await crypto.subtle.verify({ name: 'ECDSA', hash }, cryptoKey, signature, signatureInput);
    }
  } catch {
    return null;
  }

  return valid ? claims : null;
}

/** Whether verified claims make the user an administrator (role claim, or the ADMIN_SUB fallback). */
export function isAdminFromClaims(claims: JwtClaims, auth: AuthSettings, env: Env): boolean {
  const sub = claims.sub;
  if (env.ADMIN_SUB && sub === env.ADMIN_SUB) return true;
  if (!auth.adminRoleClaim || !auth.adminRoleValue) return false;
  const raw = claims[auth.adminRoleClaim];
  return Array.isArray(raw)
    ? raw.includes(auth.adminRoleValue)
    : raw !== null && typeof raw === 'object'
      ? Object.prototype.hasOwnProperty.call(raw, auth.adminRoleValue)
      : raw === auth.adminRoleValue;
}

/**
 * Decode the JWT payload (no signature check) and return the raw sub claim.
 * Only call this after the token has already been verified by authGuard.
 */
export function getSubFromToken(token: string): string | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const claims = jsonDecode(parts[1]) as JwtClaims;
    return claims.sub ?? null;
  } catch {
    return null;
  }
}

/**
 * Deterministically map a sub claim to a KV-safe userId string.
 * SHA-256 hex — same algorithm as the Express backend's subToUserId().
 */
export async function subToUserId(sub: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sub));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export interface AuthContext {
  userId: string;
  isAdmin: boolean;
}

/**
 * Auth guard for Cloudflare Workers route handlers.
 *
 * Returns:
 *   - A Response (4xx/5xx) if the request is denied — callers must return it immediately.
 *   - An AuthContext { userId, isAdmin } when auth is enabled and the token is valid.
 *   - null when auth is disabled (single-user / initial-setup mode).
 */
export async function authGuard(request: Request, env: Env): Promise<Response | AuthContext | null> {
  let settings: AppSettings;
  try {
    const raw = await env.RESUME_KV.get('settings');
    if (!raw) {
      // No settings at all. That is a brand-new install: leave it open so the administrator can
      // set it up. An instance that already has content must never fall back to "open" just
      // because its settings went missing, so it refuses everyone instead.
      const deployed = await env.RESUME_KV.get('public:config');
      return deployed === null ? null : err('Service is not configured', 503);
    }
    settings = JSON.parse(raw) as AppSettings;
  } catch {
    // Storage hiccup or corrupt settings: fail CLOSED. Treating this as "auth disabled" would
    // let anyone read and overwrite the resume and the settings for as long as it lasts.
    return err('Service temporarily unavailable', 503);
  }

  if (!settings.auth?.enabled) return null;

  const allowLocal = env.ALLOW_LOCAL_IDP === 'true';

  // Cookie session: the API signed this person in itself and the browser holds no token.
  const fromSession = await sessionContext(request, env);
  if (fromSession instanceof Response) return fromSession;
  if (fromSession) return fromSession;

  // With cookie sessions switched on, a bearer token is no longer a credential at all.
  if (settings.auth.sessionAuth) return err('Not signed in', 401);

  // Legacy: the browser sends its ID token as a bearer credential.
  const authHeader = request.headers.get('Authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    return err('Missing or invalid authorization header', 401);
  }
  const token = authHeader.slice(7);
  if (!token) return err('Empty token', 401);

  try {
    const claims = await verifyJwtClaims(token, settings.auth.authority, settings.auth.clientId, { allowLocal });
    if (!claims || !claims.sub) return err('Invalid or expired token', 401);
    return { userId: await subToUserId(claims.sub), isAdmin: isAdminFromClaims(claims, settings.auth, env) };
  } catch {
    // Any unexpected error during validation → deny access (fail closed)
    return err('Token validation failed', 401);
  }
}

// ---- Public view ----

/**
 * Which resume anonymous visitors see. Stored in KV under "public:config" as
 * { "owner": "<userId of the admin>", "theme": "<global theme filename>" }.
 * Only this owner's resume, the chosen global theme and this owner's uploads are
 * ever served without a token. Writes always require a token.
 */
export interface PublicConfig {
  owner?: string;
  theme: string;
}

export async function getPublicConfig(env: Env): Promise<PublicConfig> {
  try {
    const raw = await env.RESUME_KV.get('public:config');
    const cfg = raw ? (JSON.parse(raw) as Partial<PublicConfig>) : {};
    const owner = typeof cfg.owner === 'string' && /^[a-f0-9]{64}$/.test(cfg.owner) ? cfg.owner : undefined;
    const theme = typeof cfg.theme === 'string' && cfg.theme ? sanitizeFilename(cfg.theme) : 'default';
    return { owner, theme };
  } catch {
    return { theme: 'default' };
  }
}

/** True when the request carries no credentials at all (an anonymous visitor). */
export function isAnonymous(request: Request): boolean {
  return !request.headers.get('Authorization');
}

// ---- Default data ----

export const DEFAULT_RESUME = {
  personal: {
    name: '',
    title: { en: '', de: '' },
    email: '',
    phone: '',
    location: { en: '', de: '' },
  },
  summary: { en: '', de: '' },
  experience: [],
  education: [],
  skills: [],
  certifications: [],
  languages: [],
  projects: [],
  products: [],
  references: [],
};

export const DEFAULT_SETTINGS: AppSettings = {
  auth: {
    enabled: false,
    provider: 'generic-oidc',
    clientId: '',
    authority: '',
    redirectUri: 'https://your-site.pages.dev',
    scopes: ['openid', 'profile', 'email'],
  },
  translation: { deeplApiKey: '' },
  ai: { provider: 'openai', apiKey: '', model: '' },
};

export const DEFAULT_THEME = {
  name: 'Default',
  colors: {
    primary: '#2563eb',
    secondary: '#6b7280',
    accent: '#059669',
    text: '#1f2937',
    background: '#ffffff',
    heading: '#111827',
  },
  fonts: { heading: 'Inter', body: 'Inter', size: 'medium' },
  layout: {
    style: 'single-column',
    headerStyle: 'full-width',
    sectionOrder: [
      'personal', 'summary', 'experience', 'education', 'skills',
      'certifications', 'languages', 'projects', 'products', 'references',
    ],
    showPhoto: true,
    pageMargins: { top: 40, right: 40, bottom: 40, left: 40 },
  },
};

// ---- Base64 helpers for KV image storage ----

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  let binary = '';
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}
