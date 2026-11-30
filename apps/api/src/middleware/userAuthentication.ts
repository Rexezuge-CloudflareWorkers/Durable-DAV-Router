import type { MiddlewareHandler } from 'hono';
import { AppConfiguration } from '@durable-dav-router/backend-runtime/config';
import { Tokens } from '@durable-dav-router/backend-services/composition';
import { DEMO_USER_EMAIL } from '@durable-dav-router/shared/constants';
import { accessAuth } from '@rexezuge/http/hono';
import type { RouterEnv, RouterVariables } from '../requestContext';
import { getScope } from './scopeMiddleware';

/**
 * Cloudflare Access for `/user/*`, through the kit's `accessAuth`.
 *
 * What stays the router's: the bypass allow-list (`ENVIRONMENT` in development/dev/local/test, read through
 * `AppConfiguration` so it has one definition), and the address -> account resolution. The account is resolved *and
 * registered* here because `router_backends.owner_user_id` points at `users(id)`, so a backend registered before the
 * account existed would fail to insert. It is stored on the request as `AuthenticatedAccount` (routes need its anchor,
 * not just its id) and the kit publishes `AuthenticatedUserId` from the same resolution.
 */
function userAuthentication(): MiddlewareHandler<RouterEnv> {
  return accessAuth<Env, RouterVariables>({
    teamDomain: (env) => AppConfiguration.fromEnv(env).getTeamDomain() ?? undefined,
    policyAud: (env) => AppConfiguration.fromEnv(env).getPolicyAud() ?? undefined,
    devBypass: (env) => {
      const config = AppConfiguration.fromEnv(env);
      return { allowed: config.isBypassAllowed(), email: config.getDevAuthEmail() ?? undefined };
    },
    demo: (env) => ({ enabled: AppConfiguration.fromEnv(env).isDemoMode(), email: DEMO_USER_EMAIL }),
    resolveUserId: async (email, c) => {
      const account = await getScope(c).get(Tokens.UserService).upsertUser(email);
      c.set('AuthenticatedAccount', account);
      return { id: account.id, email: account.email };
    },
  });
}

export { userAuthentication };
