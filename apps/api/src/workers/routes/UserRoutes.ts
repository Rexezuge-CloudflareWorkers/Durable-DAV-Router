import type { RawRoutes } from '@rexezuge/http/hono';
import { userContract } from '@durable-dav-router/contracts';
import { Tokens } from '@durable-dav-router/backend-services/composition';
import { getScope } from '@/middleware';
import type { RouterVariables } from '@/requestContext';

type Register = RawRoutes<Env, RouterVariables>['registerContract'];

function registerUserProfileRoutes(register: Register): void {
  register(userContract, {
    getCurrentUser: async (_input, c) => {
      const account = c.get('AuthenticatedAccount');
      // `email` is the account's *current* sign-in address, never the frozen anchor: the SPA renders this in the header
      // and on the settings page, and an anchor can be an opaque `anchor-<hex>@users.invalid`. The route already had the
      // account from auth, so this is a confirmation that the address on file is the one Access asserted, and a failure
      // falls back to that rather than 500ing the dashboard.
      const profile = await getScope(c)
        .get(Tokens.UserService)
        .getProfileByEmail(account.email)
        .catch(() => null);
      return { email: profile?.email ?? account.email, id: account.id };
    },
  });
}

export { registerUserProfileRoutes };
