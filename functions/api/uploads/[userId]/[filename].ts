import { type Env, err, authGuard, getPublicConfig, isAnonymous, serveImage } from '../../../_shared/helpers';

// GET /api/uploads/:userId/:filename — serve a user's uploaded file (multi-user mode)
export const onRequestGet: PagesFunction<Env> = async ({ request, env, params }) => {
  // Only allow hex characters for userId (SHA-256 hash)
  const rawUserId = Array.isArray(params.userId) ? params.userId[0] : params.userId;
  const userId = rawUserId.replace(/[^a-f0-9]/g, '');
  if (!userId) return err('Invalid user', 400);

  // Anonymous visitors may only fetch the public owner's files (photo, logo of the public resume).
  const publicOwner = isAnonymous(request) ? (await getPublicConfig(env)).owner : undefined;
  const servedPublicly = !!publicOwner && publicOwner === userId;
  if (!servedPublicly) {
    // Everyone else must be signed in, and may only fetch their own uploads.
    // guard.userId is the SHA-256 userId when auth is enabled; guard is null when disabled.
    const guard = await authGuard(request, env);
    if (guard instanceof Response) return guard;
    if (guard !== null && guard.userId !== userId) return err('Forbidden', 403);
  }

  const rawFilename = Array.isArray(params.filename) ? params.filename[0] : params.filename;
  const filename = rawFilename.replace(/[^a-zA-Z0-9._-]/g, '');
  if (!filename) return err('Invalid filename', 400);

  try {
    const dataUrl = await env.RESUME_KV.get(`upload:${userId}:${filename}`);
    if (!dataUrl) return err('Not found', 404);

    // Unique client-logo names never change, so they can be cached for good. Fixed names (photo,
    // logo) are replaced on upload and a removed file should disappear soon, so those expire fast.
    // Anything that needed a token to be fetched stays out of shared caches.
    const scope = servedPublicly ? 'public' : 'private';
    const cache = filename.startsWith('client-') ? `${scope}, max-age=31536000, immutable` : `${scope}, max-age=300`;
    return serveImage(dataUrl, filename, cache);
  } catch {
    return err('Failed to serve file');
  }
};
