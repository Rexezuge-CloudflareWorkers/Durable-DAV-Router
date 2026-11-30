import type { RawRoutes } from '@rexezuge/http/hono';
import { backendsContract } from '@durable-dav-router/contracts';
import type { BackendJson } from '@durable-dav-router/contracts';
import type { RouterBackendRow } from '@durable-dav-router/backend-data/dao';
import {
  describeBackendFailure,
  fetchWithTimeout,
  forwardAuthHeaders,
  getProxyTimeoutMs,
  isTimeoutError,
  joinBackendUrl,
  markAsRouterRequest,
  stripTrailingSlashes,
  truncateSnippet,
} from '@durable-dav-router/backend-services/router';
import { getScope } from '@/middleware';
import { resolveBackendService } from './scopeAccess';
import type { AuthenticatedAccount, RouterContext, RouterVariables } from '@/requestContext';

type Register = RawRoutes<Env, RouterVariables>['registerContract'];

/**
 * A `router_backends` row as the API reports it.
 *
 * `base_url` → `baseUrl` and the rest: the row is snake_case because it is a database row, and this is the one place
 * that translation happens, so no client ever has to know the column names.
 */
function toBackendJson(r: RouterBackendRow): BackendJson {
  return {
    slug: r.slug,
    baseUrl: r.base_url,
    displayName: r.display_name,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lastSeenAt: r.last_seen_at,
    lastStatus: r.last_status,
    backendUsername: r.backend_username ?? null,
    replicaOf: r.replica_of_slug ?? null,
  };
}

/**
 * Ask a backend for its liveness and return its status, or `null` if it could not be asked at all.
 *
 * The body is released without being read. Only the status matters here, and an unread body keeps the connection (and
 * the isolate's memory) held until the runtime garbage-collects it. Buffering instead would be an unbounded read of a
 * body this path discards, since the timeout only covers the response headers.
 */
async function probeBackendHealth(baseUrl: string, timeoutMs: number, auth?: Headers): Promise<number | null> {
  try {
    const res = await fetchWithTimeout(
      new Request(`${stripTrailingSlashes(baseUrl)}/health`),
      { method: 'GET', headers: new Headers(auth), redirect: 'manual' },
      timeoutMs,
    );
    await res.body?.cancel().catch(() => undefined);
    return res.status;
  } catch {
    return null;
  }
}

/**
 * Probe a backend's liveness, record it, and read the row back.
 *
 * Identical after a create and after an edit. The probe never blocks: a backend that will not answer is still
 * registered, because refusing to save it would leave the user with no way to see or fix the problem from the UI that
 * caused it.
 *
 * The re-read is what makes the response carry the probe: `recordProbe` writes `last_status`/`last_seen_at`, and
 * returning the pre-probe row would show a health badge of `null` until the next page load. A failed re-read falls back
 * to the row already in hand, which is the correct answer.
 */
async function probeAndRefresh(c: RouterContext, owner: AuthenticatedAccount, known: RouterBackendRow): Promise<RouterBackendRow> {
  const service = resolveBackendService(getScope(c));
  const status = await probeBackendHealth(known.base_url, getProxyTimeoutMs(c.env), markAsRouterRequest(forwardAuthHeaders(c.req.raw)));
  await service.recordProbe(owner, known.slug, status);
  return await service.getBackend(owner, known.slug).catch(() => known);
}

/**
 * The username a backend's `/user/me` reported, or `null`.
 *
 * A non-JSON body is a `null`, not a throw: a backend that answers the identity lookup with an error page still has a
 * correct answer for *routing*, which is "no handle cached yet", and the caller's own request has already succeeded.
 */
function usernameOfIdentity(body: string): string | null {
  try {
    const data = JSON.parse(body) as { username?: unknown };
    return typeof data.username === 'string' && data.username.trim() ? data.username.trim() : null;
  } catch {
    return null;
  }
}

/**
One origin probe, reported the way an operator needs to read it.
*/
interface OriginProbe {
  status: number | null;
  error: string | null;
}

/**
 * Per-backend identity: the username the authenticated account owns on this backend. Usernames are per-backend, never
 * global.
 *
 * Proxies to backend `GET /user/me` with the caller's passthrough auth and caches the result in
 * `router_backends.backend_username`, which is what unauthenticated WebDAV owner routing reads. The caller's `Accept` is
 * forced to JSON so a backend that content-negotiates answers with the identity object rather than an HTML shell. A
 * failing backend answers with its own status and body, unreshaped.
 */
async function getBackendIdentity(c: RouterContext, slug: string): Promise<Response | { slug: string; username: string | null }> {
  const owner = c.get('AuthenticatedAccount');
  const service = resolveBackendService(getScope(c));
  const row = await service.getBackend(owner, slug);
  const res = await fetchWithTimeout(
    new Request(joinBackendUrl(row.base_url, '/user/me')),
    { method: 'GET', headers: markAsRouterRequest(forwardAuthHeaders(c.req.raw)), redirect: 'manual' },
    getProxyTimeoutMs(c.env),
  );
  const text = await res.text().catch(() => '');
  if (!res.ok) {
    return new Response(text || JSON.stringify({ Exception: { Type: 'BadGateway', Message: 'Backend identity lookup failed' } }), {
      status: res.status,
      headers: { 'Content-Type': res.headers.get('Content-Type') ?? 'application/json' },
    });
  }
  const username = usernameOfIdentity(text);
  await service.recordBackendUsername(owner, row.slug, username);
  return { slug: row.slug, username };
}

/**
 * Live diagnostic: what the router sees when it fetches this backend.
 *
 * Hits `<baseUrl>/health` + `<baseUrl>/user/volumes` from Worker egress (same path as the Dashboard fan-out) so a
 * `522 works-from-browser` case can be distinguished: browser-ok + router-522 means the origin and its Access/firewall
 * configuration allows browsers but not Worker fetches, which is the single most common way a self-hosted Durable-DAV
 * fails only through this router.
 */
async function probeBackend(c: RouterContext, slug: string) {
  const owner = c.get('AuthenticatedAccount');
  const service = resolveBackendService(getScope(c));
  const row = await service.getBackend(owner, slug);
  const timeoutMs = getProxyTimeoutMs(c.env);
  const auth = markAsRouterRequest(forwardAuthHeaders(c.req.raw));

  const check = async (path: string): Promise<OriginProbe> => {
    try {
      const res = await fetchWithTimeout(new Request(joinBackendUrl(row.base_url, path)), { method: 'GET', headers: auth, redirect: 'manual' }, timeoutMs);
      if (res.ok) return { status: res.status, error: null };
      const snippet = truncateSnippet(await res.text().catch(() => ''), 200);
      return { status: res.status, error: describeBackendFailure(res.status, snippet) };
    } catch (error) {
      return isTimeoutError(error)
        ? { status: 504, error: `backend probe timed out after ${timeoutMs}ms (backend slow or unreachable from Worker egress)` }
        : { status: null, error: 'backend probe failed: Worker egress could not reach baseUrl (DNS/TLS/firewall?)' };
    }
  };

  const [health, volumes] = await Promise.all([check('/health'), check('/user/volumes')]);
  await service.recordProbe(owner, row.slug, health.status).catch(() => undefined);
  return { slug: row.slug, baseUrl: row.base_url, health, volumes };
}

/**
 * The backend registry's contract handlers. Every body is validated by the contract's schema before it gets here, so
 * a non-string slug is a 400 at the boundary instead of a `TypeError` inside `normalizeSlug`; the *values* are
 * validated by `BackendService`.
 */
function registerBackendRoutes(register: Register): void {
  register(backendsContract, {
    listBackends: async (_input, c) => {
      const rows = await resolveBackendService(getScope(c)).listBackends(c.get('AuthenticatedAccount'));
      return { backends: rows.map(toBackendJson) };
    },
    createBackend: async ({ body }, c) => {
      const owner = c.get('AuthenticatedAccount');
      const created = await resolveBackendService(getScope(c)).createBackend({
        owner,
        slug: body.slug,
        baseUrl: body.baseUrl,
        displayName: body.displayName ?? null,
        replicaOf: body.replicaOf ?? null,
      });
      return toBackendJson(await probeAndRefresh(c, owner, created));
    },
    getBackend: async ({ params }, c) => toBackendJson(await resolveBackendService(getScope(c)).getBackend(c.get('AuthenticatedAccount'), params.slug)),
    updateBackend: async ({ params, body }, c) => {
      const owner = c.get('AuthenticatedAccount');
      const patch: { baseUrl?: string; displayName?: string | null; replicaOf?: string | null } = {};
      if (body.baseUrl !== undefined) patch.baseUrl = body.baseUrl;
      if (body.displayName !== undefined) patch.displayName = body.displayName;
      if (body.replicaOf !== undefined) patch.replicaOf = body.replicaOf;
      const updated = await resolveBackendService(getScope(c)).updateBackend(owner, params.slug, patch);
      // No route-cache purge: the `davRoute` lookaside revalidates every entry against D1 before it forwards
      // (`findBackendById`, then a `base_url` comparison), so an edited `base_url` is caught on the very next request and
      // re-resolved without spending a forward. Purging instead cost one delete per cached route in the whole namespace
      // (every user's, not this backend's) on a single settings-page save, against an allowance of 1,000 deletes per day.
      return toBackendJson(await probeAndRefresh(c, owner, updated));
    },
    deleteBackend: async ({ params }, c) => {
      await resolveBackendService(getScope(c)).deleteBackend(c.get('AuthenticatedAccount'), params.slug);
      // Likewise no purge: a cached route naming the removed backend fails its D1 revalidation (`findBackendById`
      // returns null) and is re-resolved on the next bare request, which is the same path an edit takes.
      return { ok: true };
    },
    getBackendIdentity: ({ params }, c) => getBackendIdentity(c, params.slug),
    probeBackend: ({ params }, c) => probeBackend(c, params.slug),
  });
}

export { registerBackendRoutes, toBackendJson };
