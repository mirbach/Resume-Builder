import { Request, Response, NextFunction } from 'express';
import { createRemoteJWKSet, jwtVerify, errors as joseErrors } from 'jose';
import { readJson } from '../lib/storage.js';
import { assertSafeUrl } from '../lib/ssrf.js';
import type { AppSettings } from '../types.js';

// Cache JWKS fetchers keyed by JWKS URI so we don't re-fetch on every request.
// jose's createRemoteJWKSet already caches the key material internally.
const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function getJwks(jwksUri: string) {
  if (!jwksCache.has(jwksUri)) {
    jwksCache.set(jwksUri, createRemoteJWKSet(new URL(jwksUri)));
  }
  return jwksCache.get(jwksUri)!;
}

const FETCH_TIMEOUT_MS = 5000;
const SUPPORTED_ALGS = ['RS256', 'RS384', 'RS512', 'ES256', 'ES384'];

async function fetchJson(url: string): Promise<unknown> {
  assertSafeUrl(url); // A10: https, public hosts only
  const res = await fetch(url, {
    redirect: 'error', // a redirect could lead somewhere assertSafeUrl never saw
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`Unexpected HTTP ${res.status}`);
  return res.json();
}

/**
 * Resolve the JWKS URI from the OIDC authority via the discovery document, which must belong to
 * that authority (OIDC Discovery §4.3).
 */
async function resolveJwksUri(authority: string): Promise<string> {
  const base = authority.replace(/\/$/, '');
  const config = (await fetchJson(`${base}/.well-known/openid-configuration`)) as { issuer?: unknown; jwks_uri?: unknown };
  if (typeof config.jwks_uri !== 'string' || typeof config.issuer !== 'string') {
    throw new Error('Bad discovery document');
  }
  if (config.issuer.replace(/\/$/, '') !== base) throw new Error('Issuer mismatch in discovery document');
  assertSafeUrl(config.jwks_uri);
  return config.jwks_uri;
}

export async function authMiddleware(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    let settings: AppSettings | null;
    try {
      settings = await readJson<AppSettings>('settings.json');
    } catch (e) {
      // No settings file yet: a fresh install, left open so the administrator can set it up.
      // Anything else (unreadable or corrupt file) must NOT switch authentication off.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.error('[auth] Cannot read settings:', e);
        res.status(503).json({ success: false, error: 'Service temporarily unavailable' });
        return;
      }
      settings = null;
    }

    // Settings missing or auth disabled: allow through
    if (!settings?.auth?.enabled) {
      next();
      return;
    }

    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      res.status(401).json({ success: false, error: 'Missing or invalid authorization header' });
      return;
    }

    const token = authHeader.slice(7);
    if (!token) {
      res.status(401).json({ success: false, error: 'Empty token' });
      return;
    }

    const { authority, clientId } = settings.auth;
    if (!authority || !clientId) {
      res.status(500).json({ success: false, error: 'Auth is enabled but authority or client id is not configured' });
      return;
    }

    const jwksUri = await resolveJwksUri(authority);
    const JWKS = getJwks(jwksUri);

    const { payload } = await jwtVerify(token, JWKS, {
      issuer: authority.replace(/\/$/, ''),
      audience: clientId, // required: a token for another application must not be accepted
      algorithms: SUPPORTED_ALGS,
      requiredClaims: ['exp', 'sub'], // a token that never expires is not acceptable
    });

    const { adminRoleClaim, adminRoleValue } = settings.auth;
    let roleMatch = false;
    if (adminRoleClaim && adminRoleValue) {
      const rawClaim = payload[adminRoleClaim];
      roleMatch = Array.isArray(rawClaim)
        ? rawClaim.includes(adminRoleValue)
        : rawClaim !== null && typeof rawClaim === 'object'
          ? Object.prototype.hasOwnProperty.call(rawClaim, adminRoleValue)
          : rawClaim === adminRoleValue;
    }
    const subMatch = !!process.env.ADMIN_SUB && payload.sub === process.env.ADMIN_SUB;

    req.user = {
      sub: payload.sub as string,
      email: payload['email'] as string | undefined,
      name: (payload['name'] ?? payload['preferred_username']) as string | undefined,
      isAdmin: roleMatch || subMatch,
    };

    next();
  } catch (err) {
    if (err instanceof joseErrors.JWTExpired) {
      res.status(401).json({ success: false, error: 'Token expired' });
    } else if (
      err instanceof joseErrors.JWTClaimValidationFailed ||
      err instanceof joseErrors.JWSSignatureVerificationFailed ||
      err instanceof joseErrors.JWSInvalid ||
      err instanceof joseErrors.JWTInvalid
    ) {
      res.status(401).json({ success: false, error: 'Invalid token' });
    } else {
      // Unexpected error (network, config) — log and reject rather than fail open
      console.error('[auth] Unexpected error during token validation:', err);
      res.status(500).json({ success: false, error: 'Token validation failed' });
    }
  }
}

