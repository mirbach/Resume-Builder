/**
 * Turns a user-supplied link into something safe to put in an href: http(s) only. Anything else
 * (javascript:, data:, vbscript:, file: ...) returns undefined, so it renders as plain text.
 * A bare "example.com" gets https://.
 */
export function safeHref(url: string | undefined | null): string | undefined {
  const value = url?.trim();
  if (!value) return undefined;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(value) ? value : `https://${value}`;
  try {
    const parsed = new URL(withScheme);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}
