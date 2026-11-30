import type { Context, Next } from 'hono';
import { asScopedContext, getRequestScope, setRequestScope } from '@rexezuge/runtime';
import { createRequestScope } from '@durable-dav-router/backend-services/composition';
import type { RouterEnv } from '../requestContext';

type ScopeContext = Context<RouterEnv>;

/**
 * Single-scope-per-request middleware (composition-root pattern).
 * Creates one `Container` per request and stores it on the Hono context.
 * Handlers resolve via `getScope(c)` instead of calling `createRequestScope(c.env)` per handler, which minted N scopes
 * per request and defeated singleton memoization.
 */
async function scopeMiddleware(c: ScopeContext, next: Next): Promise<void> {
  setRequestScope(asScopedContext(c), createRequestScope(c.env));
  await next();
}

/**
 * The request's scope. Prefers the container `scopeMiddleware` installed; falls back to a fresh one for call sites
 * outside the middleware order (a helper run from a test).
 */
function getScope(c: Pick<ScopeContext, 'get' | 'env'>): ReturnType<typeof createRequestScope> {
  try {
    return getRequestScope(asScopedContext(c));
  } catch {
    return createRequestScope(c.env);
  }
}

export { getScope, scopeMiddleware };
