import {
  type Env, err, authGuard, arrayBufferToBase64, rateLimit, errorResponse, HttpError, json,
  IMAGE_MIME_TO_EXT, sniffImageType,
} from '../../_shared/helpers';

// SVG excluded: can contain embedded scripts (stored XSS). (A03)
const MAX_SIZE = 5 * 1024 * 1024; // 5 MB
const MAX_REQUEST_SIZE = MAX_SIZE + 64 * 1024; // the file plus multipart framing
const MAX_CLIENT_LOGOS = 100; // per user: stops one account filling the storage

const KNOWN_EXTS = ['.jpg', '.jpeg', '.png', '.gif', '.webp'];

// POST /api/upload/photo, /api/upload/logo and /api/upload/client
// photo and logo use a fixed filename per type, so a new upload replaces the old one.
// client (a project's client logo) gets a unique filename: there can be many of them.
// Returns a user-scoped path when auth is enabled: /api/uploads/{userId}/{filename}
export const onRequestPost: PagesFunction<Env> = async ({ request, env, params }) => {
  const guard = await authGuard(request, env);
  if (guard instanceof Response) return guard;

  const type = Array.isArray(params.type) ? params.type[0] : params.type;
  if (type !== 'photo' && type !== 'logo' && type !== 'client') {
    return err('Upload type must be "photo", "logo" or "client"', 400);
  }

  const limited = await rateLimit(env, request, 'upload', guard?.userId, 60, 3600);
  if (limited) return limited;

  try {
    if (Number(request.headers.get('Content-Length') ?? 0) > MAX_REQUEST_SIZE) {
      throw new HttpError(413, 'File too large (max 5 MB)');
    }
    const formData = await request.formData();
    const file = formData.get('file') as File | null;

    if (!file || typeof file === 'string') return err('No file uploaded', 400);

    const buffer = await file.arrayBuffer();
    if (buffer.byteLength > MAX_SIZE) return err('File too large (max 5 MB)', 400);

    // Decide the type from the bytes, not from what the browser claims.
    const mime = sniffImageType(new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 16)));
    if (!mime || !(mime in IMAGE_MIME_TO_EXT)) return err('Invalid file type', 400);
    const ext = IMAGE_MIME_TO_EXT[mime];

    const filename = type === 'client' ? `client-${crypto.randomUUID()}${ext}` : `${type}${ext}`;
    const scope = guard ? `upload:${guard.userId}:` : 'upload:';

    if (type === 'client') {
      const existing = await env.RESUME_KV.list({ prefix: `${scope}client-`, limit: MAX_CLIENT_LOGOS + 1 });
      if (existing.keys.length >= MAX_CLIENT_LOGOS) return err('Too many client logos; remove some first', 400);
    } else {
      // Delete any previous upload for this type (different extension)
      for (const e of KNOWN_EXTS) {
        await env.RESUME_KV.delete(`${scope}${type}${e}`);
      }
    }

    const dataUrl = `data:${mime};base64,${arrayBufferToBase64(buffer)}`;
    await env.RESUME_KV.put(`${scope}${filename}`, dataUrl);

    const path = guard ? `/api/uploads/${guard.userId}/${filename}` : `/api/uploads/${filename}`;
    return json({ success: true, data: { path, filename } });
  } catch (e) {
    return errorResponse(e, 'Upload failed');
  }
};
