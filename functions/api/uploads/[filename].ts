import { type Env, err, serveImage } from '../../_shared/helpers';

// GET /api/uploads/:filename — legacy single-user mode only (auth disabled)
export const onRequestGet: PagesFunction<Env> = async ({ env, params }) => {
  const raw = Array.isArray(params.filename) ? params.filename[0] : params.filename;
  // Only allow safe filename characters
  const filename = raw.replace(/[^a-zA-Z0-9._-]/g, '');
  if (!filename) return err('Invalid filename', 400);

  try {
    const dataUrl = await env.RESUME_KV.get(`upload:${filename}`);
    if (!dataUrl) return err('Not found', 404);
    // Fixed names (photo, logo) get replaced; unique client names never change.
    return serveImage(dataUrl, filename, filename.startsWith('client-') ? 'public, max-age=31536000, immutable' : 'public, max-age=300');
  } catch {
    return err('Failed to serve file');
  }
};
