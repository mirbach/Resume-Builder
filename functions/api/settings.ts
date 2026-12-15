import {
  type Env, json, ok, err, authGuard, readJsonBody, isPlainObject, errorResponse, assertSafeUrl, DEFAULT_SETTINGS,
} from '../_shared/helpers';

interface AppSettings {
  auth: {
    enabled: boolean; provider: string; clientId: string; authority: string; redirectUri: string; scopes: string[];
    adminRoleClaim?: string; adminRoleValue?: string; sessionAuth?: boolean;
  };
  translation: { deeplApiKey: string };
  ai: { provider: string; apiKey: string; model: string };
}

const MAX_SETTINGS_BYTES = 64 * 1024;
const AUTH_PROVIDERS = ['entra-id', 'zitadel', 'authentik', 'generic-oidc'];
const AI_PROVIDERS = ['openai', 'grok', 'google'];
const SCOPE_RE = /^[A-Za-z0-9:._/-]{1,100}$/;
const MODEL_RE = /^[A-Za-z0-9._:/-]{1,100}$/;

class SettingsError extends Error {}

function text(v: unknown, field: string, max: number, required = false): string {
  if (v === undefined || v === null || v === '') {
    if (required) throw new SettingsError(`${field} is required`);
    return '';
  }
  if (typeof v !== 'string' || v.length > max) throw new SettingsError(`${field} must be text of at most ${max} characters`);
  return v.trim();
}

/** Accepts only the known fields, with the right types. Anything else is dropped. */
function validateSettings(input: unknown, existing: AppSettings): AppSettings {
  if (!isPlainObject(input)) throw new SettingsError('Invalid settings');
  const auth = isPlainObject(input.auth) ? input.auth : {};
  const translation = isPlainObject(input.translation) ? input.translation : {};
  const ai = isPlainObject(input.ai) ? input.ai : {};

  const enabled = auth.enabled === true;
  const provider = text(auth.provider, 'auth.provider', 40) || 'generic-oidc';
  if (!AUTH_PROVIDERS.includes(provider)) throw new SettingsError('Unknown auth provider');

  const authority = text(auth.authority, 'auth.authority', 500).replace(/\/$/, '');
  const clientId = text(auth.clientId, 'auth.clientId', 200);
  const redirectUri = text(auth.redirectUri, 'auth.redirectUri', 500);
  if (authority) {
    try { assertSafeUrl(authority); } catch (e) { throw new SettingsError(`auth.authority: ${(e as Error).message}`); }
  }
  if (redirectUri) {
    let u: URL;
    try { u = new URL(redirectUri); } catch { throw new SettingsError('auth.redirectUri is not a valid URL'); }
    const localDev = u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
    if (u.protocol !== 'https:' && !localDev) throw new SettingsError('auth.redirectUri must use HTTPS');
  }
  // Turning sign-in on without an authority and client id would lock everybody out.
  if (enabled && (!authority || !clientId)) throw new SettingsError('Sign-in needs an authority and a client id');

  const scopes = Array.isArray(auth.scopes) ? auth.scopes : DEFAULT_SETTINGS.auth.scopes;
  if (scopes.length > 20 || !scopes.every((sc) => typeof sc === 'string' && SCOPE_RE.test(sc))) {
    throw new SettingsError('auth.scopes is invalid');
  }

  // Not touched by an old client that does not know the field: it keeps its stored value.
  const sessionAuth = auth.sessionAuth === undefined ? existing.auth?.sessionAuth === true : auth.sessionAuth === true;
  if (enabled && sessionAuth && !redirectUri) throw new SettingsError('Cookie sessions need a redirect URI');

  const adminRoleClaim = text(auth.adminRoleClaim, 'auth.adminRoleClaim', 200);
  const adminRoleValue = text(auth.adminRoleValue, 'auth.adminRoleValue', 200);

  const aiProvider = text(ai.provider, 'ai.provider', 40) || 'openai';
  if (!AI_PROVIDERS.includes(aiProvider)) throw new SettingsError('Unknown AI provider');
  const model = text(ai.model, 'ai.model', 100);
  if (model && !MODEL_RE.test(model)) throw new SettingsError('ai.model contains invalid characters');

  // Keys are only replaced when a new one is sent; an empty field keeps the stored key.
  const deeplApiKey = text(translation.deeplApiKey, 'translation.deeplApiKey', 200);
  const aiApiKey = text(ai.apiKey, 'ai.apiKey', 500);

  return {
    auth: {
      enabled, provider, clientId, authority, redirectUri, scopes: scopes as string[], ...(sessionAuth ? { sessionAuth } : {}),
      ...(adminRoleClaim ? { adminRoleClaim } : {}),
      ...(adminRoleValue ? { adminRoleValue } : {}),
    },
    translation: { deeplApiKey: deeplApiKey || existing.translation?.deeplApiKey || '' },
    ai: { provider: aiProvider, model, apiKey: aiApiKey || existing.ai?.apiKey || '' },
  };
}

/** What a browser may see: never a key, and role names only for an administrator. */
function toSafe(settings: AppSettings, isAdmin: boolean): AppSettings {
  const { adminRoleClaim, adminRoleValue, ...auth } = settings.auth;
  return {
    ...settings,
    auth: isAdmin ? { ...auth, adminRoleClaim, adminRoleValue } : auth,
    translation: { deeplApiKey: '' },
    ai: { ...settings.ai, apiKey: '' },
  };
}

// GET /api/settings
// Public endpoint (the sign-in screen needs the authority and client id). Optionally checks the
// token to return isAdmin; the admin role claim and value are only sent to administrators.
export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  // Attempt auth to determine isAdmin — but never block this endpoint on auth failure.
  const guardResult = await authGuard(request, env);
  const isAdmin = guardResult instanceof Response ? false : (guardResult?.isAdmin ?? false);

  try {
    const raw = await env.RESUME_KV.get('settings');
    const data: AppSettings = raw ? JSON.parse(raw) : (DEFAULT_SETTINGS as AppSettings);

    const keysConfigured = {
      deeplApiKey: !!data.translation?.deeplApiKey?.trim(),
      aiApiKey: !!data.ai?.apiKey?.trim(),
    };

    return json({ success: true, data: toSafe(data, isAdmin), keysConfigured, isAdmin });
  } catch {
    return json({ success: true, data: DEFAULT_SETTINGS, keysConfigured: { deeplApiKey: false, aiApiKey: false }, isAdmin: false });
  }
};

// PUT /api/settings
// Validated against a fixed shape. Key fields are only overwritten if a non-empty value is provided.
export const onRequestPut: PagesFunction<Env> = async ({ request, env }) => {
  const guard = await authGuard(request, env);
  if (guard instanceof Response) return guard;

  // When auth is enabled, only admins may modify settings.
  if (guard !== null && !guard.isAdmin) {
    return err('Forbidden: admin access required', 403);
  }

  try {
    const incoming = await readJsonBody(request, MAX_SETTINGS_BYTES);
    let existing: AppSettings;
    try {
      const raw = await env.RESUME_KV.get('settings');
      existing = raw ? JSON.parse(raw) : (DEFAULT_SETTINGS as AppSettings);
    } catch {
      return err('Service temporarily unavailable', 503); // never overwrite what could not be read
    }

    const merged = validateSettings(incoming, existing);
    await env.RESUME_KV.put('settings', JSON.stringify(merged));

    const keysConfigured = {
      deeplApiKey: !!merged.translation.deeplApiKey.trim(),
      aiApiKey: !!merged.ai.apiKey.trim(),
    };
    return ok(toSafe(merged, true), keysConfigured);
  } catch (e) {
    if (e instanceof SettingsError) return err(e.message, 400);
    return errorResponse(e, 'Failed to save settings');
  }
};
