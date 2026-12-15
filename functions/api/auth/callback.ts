import { type Env } from '../../_shared/helpers';
import { handleCallback } from '../../_shared/session';
export const onRequestPost: PagesFunction<Env> = ({ request, env }) => handleCallback(request, env);
