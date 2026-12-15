import type { Env } from '../_shared/helpers';

// Security headers for every /api response. The static `_headers` file does not apply to
// responses produced by Pages Functions, so the API sets them here.
const API_HEADERS: Record<string, string> = {
  // A JSON API is never a document: nothing may load, run or be framed from it.
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy':
    'accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

export const onRequest: PagesFunction<Env> = async ({ next }) => {
  const response = await next();
  const headers = new Headers(response.headers);
  // A handler's own value wins (uploads set a stricter CSP with sandbox).
  for (const [name, value] of Object.entries(API_HEADERS)) {
    if (!headers.has(name)) headers.set(name, value);
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
};
