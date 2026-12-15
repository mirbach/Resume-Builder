import { type Env } from '../../_shared/helpers';
import { handleLogout } from '../../_shared/session';
export const onRequestPost: PagesFunction<Env> = ({ request, env }) => handleLogout(request, env);
