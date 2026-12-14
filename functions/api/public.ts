import { type Env, ok, err, getPublicConfig, DEFAULT_RESUME, DEFAULT_THEME } from '../_shared/helpers';

// GET /api/public — the resume anonymous visitors see: the public owner's resume and a
// global theme. No token needed, read-only, nothing else is exposed.
export const onRequestGet: PagesFunction<Env> = async ({ env }) => {
  try {
    const cfg = await getPublicConfig(env);

    // Multi-user mode keeps the resume under the owner's id; single-user mode under "resume".
    const resumeRaw = await env.RESUME_KV.get(cfg.owner ? `resume:${cfg.owner}` : 'resume');
    const resume = resumeRaw ? JSON.parse(resumeRaw) : DEFAULT_RESUME;

    const themeRaw = (await env.RESUME_KV.get(`theme:${cfg.theme}`)) ?? (await env.RESUME_KV.get('theme:default'));
    const theme = themeRaw ? JSON.parse(themeRaw) : DEFAULT_THEME;

    return new Response(JSON.stringify({ success: true, data: { resume, theme } }), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' },
    });
  } catch {
    return err('Failed to load the public resume');
  }
};
