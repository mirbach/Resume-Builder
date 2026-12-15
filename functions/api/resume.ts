import { type Env, ok, err, authGuard, readJsonBody, isPlainObject, errorResponse, rateLimit, DEFAULT_RESUME } from '../_shared/helpers';

const MAX_RESUME_BYTES = 2 * 1024 * 1024; // images are uploads, never inlined: a resume is text

// GET /api/resume — scoped to user when auth is enabled
export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  const guard = await authGuard(request, env);
  if (guard instanceof Response) return guard;

  try {
    const key = guard ? `resume:${guard.userId}` : 'resume';
    const raw = await env.RESUME_KV.get(key);
    const data = raw ? JSON.parse(raw) : DEFAULT_RESUME;
    return ok(data);
  } catch {
    return err('Failed to load resume data');
  }
};

// PUT /api/resume
export const onRequestPut: PagesFunction<Env> = async ({ request, env }) => {
  const guard = await authGuard(request, env);
  if (guard instanceof Response) return guard;

  const limited = await rateLimit(env, request, 'resume-write', guard?.userId, 3000, 3600);
  if (limited) return limited;

  try {
    const data = await readJsonBody(request, MAX_RESUME_BYTES);
    if (!isPlainObject(data) || !isPlainObject(data.personal)) return err('Invalid resume data', 400);
    const key = guard ? `resume:${guard.userId}` : 'resume';
    await env.RESUME_KV.put(key, JSON.stringify(data));
    return ok(data);
  } catch (e) {
    return errorResponse(e, 'Failed to save resume data');
  }
};
