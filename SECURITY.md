# Security notes

What the Resume Builder does to protect itself, and what to check when you change it.
Report problems privately to the maintainer; please do not open a public issue.

## Sign-in and access

- **Cookie sessions** (Settings > Authentication > "Cookie sessions", Cloudflare Pages only): the API
  runs the OpenID Connect authorization code flow with PKCE, `state` and `nonce` itself
  (`functions/_shared/session.ts`). It checks the ID token once (signature, issuer, audience,
  expiry, nonce) and then gives the browser only an opaque session id in an `HttpOnly`, `Secure`,
  `SameSite=Lax` cookie (`__Host-rb_session`). No token ever reaches page JavaScript, and signing
  out deletes the session on the server, so a copied cookie stops working. Sessions last at most
  8 hours (or until the ID token expires, if sooner). The ID token is kept in KV only, to tell the
  provider which session to end; the browser gets a one-time link instead of the provider's
  sign-out address.
  - Every state-changing request that carries the cookie must come from this very origin
    (`Origin` header), on top of `SameSite=Lax`.
  - A flow is tied to the browser that started it (`rb_flow` cookie) and works once, so an
    authorization code pushed into somebody else's browser is refused.
  - With cookie sessions on, a bearer token is no longer accepted by the API.
  - To roll back, switch the setting off (or set `auth.sessionAuth` to `false` in the `settings`
    KV entry); everyone signs in again.
- **Legacy mode** (setting off, and the self-hosted backend): the browser keeps the ID token in
  `sessionStorage` and sends it as a bearer token.
- Token checks (`functions/_shared/helpers.ts`): RS/ES signature against the provider's published
  keys, `iss`, `aud` (this client), `exp` (required), `nbf` and `sub`. Keys are cached for 10
  minutes and refreshed at most once a minute, so a forged token cannot hammer the identity
  provider. Redirects from the provider are never followed (use `redirect: 'manual'`: Workers
  reject `'error'` unless a compatibility flag is set).
- **The API fails closed.** If the settings cannot be read or parsed it answers 503 and lets nobody
  in. Missing settings are only treated as "first set-up, open" while the instance is empty
  (no `public:config` yet); a deployed instance with missing settings refuses everyone.
- Only the owner's resume, the chosen theme and the owner's images are public (`/api/public` and
  `/api/uploads/<owner>/...`). Everything else needs a session. Administrators are recognised by
  the role claim in Settings or by `ADMIN_SUB`; the role names are not sent to anyone else.

## Input and output

- Request bodies have size limits (resume 2 MB, settings 64 KB, themes 256 KB). Settings are
  validated against a fixed shape; unknown fields are dropped. The identity-provider URL must be
  https and a public host (no loopback, private, link-local or metadata addresses, no
  redirects).
- Uploads are identified by their bytes, not by the file name or the type the browser reports:
  JPEG, PNG, GIF and WebP only (no SVG). A user can store at most 100 client logos. Served images
  carry `nosniff` and a sandboxing CSP.
- Links from the resume data are only rendered as links when they are http(s) (`lib/url.ts`),
  on the page, in the About page and in the PDF.
- Translation and AI review spend the administrator's API keys: they are limited per user
  (120 and 30 per hour), as are uploads (60) and resume saves (3,000, since the editor autosaves). The limiter is best effort
  (KV is eventually consistent); a Cloudflare rate-limiting rule is the hard stop.

## Headers

- Pages (`packages/frontend/public/_headers`): a Content-Security-Policy with `script-src 'self'`
  (no inline scripts), plus `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`,
  `Permissions-Policy` and `Cross-Origin-Opener-Policy`. The About page may be embedded only by
  sovereigncyber.us.
- API (`functions/api/_middleware.ts`): the same set, with `default-src 'none'`. `_headers` does not
  apply to function responses, which is why the API has its own.
- If you add a script, font, image host or inline style, check the browser console for CSP
  violations. `'wasm-unsafe-eval'` is there for the PDF export only.
- HSTS is set by Cloudflare for the whole zone, not by this project.

## Checks

- `npm run test:security` (also runs in CI): fail-closed behaviour, token checks with real signed
  tokens, cookie sessions against a fake identity provider (CSRF, replay, wrong nonce, sign-out),
  the SSRF guard, upload sniffing, body limits and the rate limiter. The fake `fetch` rejects
  `redirect: 'error'` like Workers do.
- CI runs `npm audit --omit=dev --audit-level=high` on every push.
