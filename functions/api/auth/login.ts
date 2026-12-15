import { type Env } from '../../_shared/helpers';
import { handleLogin } from '../../_shared/session';
export const onRequestPost: PagesFunction<Env> = ({ request, env }) => handleLogin(request, env);
