import { Router, Request, Response } from 'express';
import { readJson, writeJson } from '../lib/storage.js';
import { invalidateProvider } from '../lib/get-provider.js';
import { assertSafeUrl } from '../lib/ssrf.js';
import type { AppSettings } from '../types.js';

const router = Router();

const DEFAULTS: AppSettings = {
  auth: {
    enabled: false,
    provider: 'generic-oidc',
    clientId: '',
    authority: '',
    redirectUri: 'http://localhost:5173/callback',
    scopes: ['openid', 'profile', 'email'],
  },
  translation: { deeplApiKey: '' },
  ai: { provider: 'openai', apiKey: '', model: '' },
  storage: {
    provider: 'local',
    s3: { bucket: '', region: 'us-east-1', accessKeyId: '', secretAccessKey: '', prefix: '', endpoint: '' },
    sharepoint: { tenantId: '', clientId: '', clientSecret: '', siteUrl: '', driveName: '', folderPath: '' },
  },
};

// GET /api/settings
// Returns settings with secret values stripped — only indicates whether each is configured.
// Also returns isAdmin based on the authenticated user's role claim (or ADMIN_SUB fallback).
router.get('/', async (req: Request, res: Response) => {
  try {
    const settings = await readJson<AppSettings>('settings.json').catch(() => DEFAULTS);

    const keysConfigured = {
      deeplApiKey: !!settings.translation?.deeplApiKey?.trim(),
      aiApiKey: !!settings.ai?.apiKey?.trim(),
      s3SecretKey: !!settings.storage?.s3?.secretAccessKey?.trim(),
      sharePointClientSecret: !!settings.storage?.sharepoint?.clientSecret?.trim(),
    };

    // The admin role claim and value are only for administrators.
    const { adminRoleClaim: _claim, adminRoleValue: _value, ...publicAuth } = settings.auth ?? DEFAULTS.auth;
    const safe: AppSettings = {
      ...settings,
      auth: (req.user?.isAdmin || (!req.user && !settings.auth?.enabled)) ? (settings.auth ?? DEFAULTS.auth) : publicAuth,
      translation: { deeplApiKey: '' },
      ai: { ...settings.ai, apiKey: '' },
      storage: {
        ...settings.storage,
        provider: settings.storage?.provider ?? 'local',
        s3: { ...(settings.storage?.s3 ?? DEFAULTS.storage.s3), secretAccessKey: '' },
        sharepoint: { ...(settings.storage?.sharepoint ?? DEFAULTS.storage.sharepoint), clientSecret: '' },
      },
    };

    res.json({ success: true, data: safe, keysConfigured, isAdmin: req.user?.isAdmin ?? false });
  } catch {
    res.status(500).json({ success: false, error: 'Failed to load settings' });
  }
});

// PUT /api/settings
// Merges with existing — secrets are only overwritten if a non-empty value is provided.
router.put('/', async (req: Request, res: Response) => {
  // When auth is enabled, only admins may change settings.
  // In single-user mode (auth disabled) req.user is absent and the check is skipped.
  if (req.user && !req.user.isAdmin) {
    res.status(403).json({ success: false, error: 'Forbidden: admin access required' });
    return;
  }

  try {
    const incoming = req.body as AppSettings;
    if (!incoming || typeof incoming !== 'object' || !incoming.auth || typeof incoming.auth !== 'object') {
      res.status(400).json({ success: false, error: 'Invalid settings' });
      return;
    }
    const { authority, clientId, redirectUri, enabled } = incoming.auth;
    try {
      if (authority) assertSafeUrl(authority);
      if (redirectUri) {
        const u = new URL(redirectUri);
        const localDev = u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
        if (u.protocol !== 'https:' && !localDev) throw new Error('redirectUri must use HTTPS');
      }
      // Turning sign-in on without an authority and client id would lock everybody out.
      if (enabled && (!authority || !clientId)) throw new Error('Sign-in needs an authority and a client id');
    } catch (e) {
      res.status(400).json({ success: false, error: `Invalid auth settings: ${(e as Error).message}` });
      return;
    }
    const existing = await readJson<AppSettings>('settings.json').catch(() => DEFAULTS);

    const merged: AppSettings = {
      ...incoming,
      // Cookie sessions exist only in the Cloudflare Pages API; this backend signs people in with tokens.
      auth: { ...incoming.auth, sessionAuth: undefined } as AppSettings['auth'],
      translation: {
        deeplApiKey: incoming.translation?.deeplApiKey?.trim()
          ? incoming.translation.deeplApiKey
          : existing.translation?.deeplApiKey ?? '',
      },
      ai: {
        ...incoming.ai,
        apiKey: incoming.ai?.apiKey?.trim()
          ? incoming.ai.apiKey
          : existing.ai?.apiKey ?? '',
      },
      storage: {
        provider: incoming.storage?.provider ?? existing.storage?.provider ?? 'local',
        s3: {
          ...(incoming.storage?.s3 ?? DEFAULTS.storage.s3),
          secretAccessKey: incoming.storage?.s3?.secretAccessKey?.trim()
            ? incoming.storage.s3.secretAccessKey
            : existing.storage?.s3?.secretAccessKey ?? '',
        },
        sharepoint: {
          ...(incoming.storage?.sharepoint ?? DEFAULTS.storage.sharepoint),
          clientSecret: incoming.storage?.sharepoint?.clientSecret?.trim()
            ? incoming.storage.sharepoint.clientSecret
            : existing.storage?.sharepoint?.clientSecret ?? '',
        },
      },
    };

    await writeJson('settings.json', merged);
    invalidateProvider();

    const keysConfigured = {
      deeplApiKey: !!merged.translation?.deeplApiKey?.trim(),
      aiApiKey: !!merged.ai?.apiKey?.trim(),
      s3SecretKey: !!merged.storage?.s3?.secretAccessKey?.trim(),
      sharePointClientSecret: !!merged.storage?.sharepoint?.clientSecret?.trim(),
    };
    const safe: AppSettings = {
      ...merged,
      translation: { deeplApiKey: '' },
      ai: { ...merged.ai, apiKey: '' },
      storage: {
        ...merged.storage,
        s3: { ...merged.storage.s3, secretAccessKey: '' },
        sharepoint: { ...merged.storage.sharepoint, clientSecret: '' },
      },
    };

    res.json({ success: true, data: safe, keysConfigured });
  } catch {
    res.status(500).json({ success: false, error: 'Failed to save settings' });
  }
});

export default router;
