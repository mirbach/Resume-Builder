import { type Env } from '../../_shared/helpers';
import { handleSession } from '../../_shared/session';
export const onRequestGet: PagesFunction<Env> = ({ request, env }) => handleSession(request, env);
