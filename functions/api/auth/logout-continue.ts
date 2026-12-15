import { type Env } from '../../_shared/helpers';
import { handleLogoutContinue } from '../../_shared/session';
export const onRequestGet: PagesFunction<Env> = ({ request, env }) => handleLogoutContinue(request, env);
