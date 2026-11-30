import type { Context } from 'hono';
import type { FamilyEnv } from '@rexezuge/http/hono';
import type { AccountIdentity } from '@durable-dav-router/backend-services/identity';

/**
 * The authenticated caller's account, as recorded on the request by `userAuthentication`.
 *
 * The address Access asserts is an *attribute* of the account, not its identity: keying owner-scoped queries on the
 * string meant every one of them was keyed on a value the user could not change without losing access to everything
 * registered under it. The id is the identity, and it survives an address change.
 *
 * `anchorEmail` is the frozen value `router_backends.owner_email` stores. It rides on the context because it is the
 * only way to satisfy that foreign key, and it is not something a route should compute.
 */
type AuthenticatedAccount = AccountIdentity;

/**
The variables the router adds to the kit's: the resolved account (`/user/*` only).
*/
type RouterVariables = { AuthenticatedAccount: AuthenticatedAccount };

/**
 * Hono environment shared by every route, middleware and the worker itself: the kit's `FamilyEnv` (bindings, request
 * id, logger, `AuthenticatedUserId`) plus the router's account.
 */
type RouterEnv = FamilyEnv<Env, RouterVariables>;

type RouterContext = Context<RouterEnv>;

export type { AuthenticatedAccount, RouterContext, RouterEnv, RouterVariables };
