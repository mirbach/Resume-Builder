# Security notes

What the Resume Builder does to protect itself, and what to check when you change it.
Report problems privately to the maintainer; please do not open a public issue.

## Sign-in and access

- Sign-in is OpenID Connect (authorization code flow with PKCE, `state` checked). Tokens live in
  `sessionStorage`, so they go away with the tab.
- The API verifies the ID token itself (`functions/_shared/helpers.ts`): RS/ES signature against
  the provider's published keys, and `iss`, `aud` (this client), `exp` (required), `nbf` and
  `sub`. Keys are cached for 10 minutes and refreshed at most once a minute, so a forged token
  cannot be used to hammer the identity provider.
- **The API fails closed.** If the settings cannot be read or parsed it answers 503 and lets nobody
  in. Missing settings are only treated as "first set-up, open" while the instance is empty
  (no `public:config` yet); a deployed instance with missing settings refuses everyone.
- Only the owner's resume, the chosen theme and the owner's images are public (`/api/public` and
  `/api/uploads/<owner>/...`). Everything else needs a token. Administrators are recognised by the
  role claim in Settings or by `ADMIN_SUB`; the role names are not sent to anyone else.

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
  tokens, the SSRF guard, upload sniffing, body limits and the rate limiter.
- CI runs `npm audit --omit=dev --audit-level=high` on every push.
