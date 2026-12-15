import { type Env, ok, err, authGuard, readJsonBody, isPlainObject, errorResponse, rateLimit } from '../_shared/helpers';

// POST /api/translate
export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  const guard = await authGuard(request, env);
  if (guard instanceof Response) return guard;

  // Translation spends the administrator's DeepL quota: cap what one account can use.
  const limited = await rateLimit(env, request, 'translate', guard?.userId, 120, 3600);
  if (limited) return limited;

  try {
    const body = await readJsonBody(request, 32 * 1024);
    if (!isPlainObject(body)) return err('Invalid request', 400);
    const { text, from, to } = body as { text: string; from: string; to: string };

    if (!text || !from || !to) {
      return err('Missing required fields: text, from, to', 400);
    }
    if (!['en', 'de'].includes(from) || !['en', 'de'].includes(to)) {
      return err('Unsupported language. Only "en" and "de" are supported.', 400);
    }
    // Limit text size to prevent API key exhaustion (A04)
    if (typeof text !== 'string' || text.length > 10_000) {
      return err('Text exceeds maximum allowed length of 10,000 characters.', 400);
    }

    const raw = await env.RESUME_KV.get('settings');
    const settings = raw ? JSON.parse(raw) as Record<string, unknown> : null;
    const apiKey = (settings?.translation as { deeplApiKey?: string } | undefined)?.deeplApiKey?.trim();

    if (!apiKey) {
      return err('DeepL API key not configured. Go to Settings → Translation to add your key.', 400);
    }

    const response = await fetch('https://api-free.deepl.com/v2/translate', {
      method: 'POST',
      headers: {
        Authorization: `DeepL-Auth-Key ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        text: [text],
        source_lang: from.toUpperCase(),
        target_lang: to.toUpperCase(),
      }),
      signal: AbortSignal.timeout(20_000),
    });

    if (!response.ok) {
      if (response.status === 403) {
        return err('Invalid DeepL API key.', 400);
      }
      return err('Translation service error. Please try again later.');
    }

    const data = await response.json() as { translations: { text: string }[] };
    const translated = data.translations[0]?.text ?? '';

    return ok(translated);
  } catch (e) {
    return errorResponse(e, 'Translation request failed');
  }
};
