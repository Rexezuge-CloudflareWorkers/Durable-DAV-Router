import type { Hono } from 'hono';
import { NotFoundError } from '@rexezuge/errors';
import { createLogger } from '@rexezuge/runtime';
import type { RawRoutes } from '@rexezuge/http/hono';
import {
  bodylessMethods,
  buildProxiedHeaders,
  describeBackendFailure,
  explicitBackendSlug,
  fetchWithTimeout,
  forwardAuthHeaders,
  forwardDavRequest,
  getProxyTimeoutMs,
  invalidateCachedRoute,
  isTimeoutError,
  joinBackendUrl,
  joinBackendUrlWithoutSelector,
  markAsRouterRequest,
  ROUTER_USER_AGENT,
  routerOriginFor,
  selectBackend,
  truncateSnippet,
  withRouterOrigin,
} from '@durable-dav-router/backend-services/router';
import { volumesContract } from '@durable-dav-router/contracts';
import type { AggregatedVolumeJson, BackendHealthJson } from '@durable-dav-router/contracts';
import { SUPPORT_METHODS } from '@durable-dav-router/webdav';
import { getScope } from '@/middleware';
import { resolveBackendService, resolveKvCache } from './scopeAccess';
import type { AuthenticatedAccount, RouterContext, RouterEnv, RouterVariables } from '@/requestContext';

type Register = RawRoutes<Env, RouterVariables>['registerContract'];

const logger = createLogger('AggregatedVolumes', 'Rexezuge-CloudflareWorkers/Durable-DAV-Router');

/**
Non-DAV verbs this plane accepts in addition to `SUPPORT_METHODS`.

`/credentials/*` under the browser plane is JSON management, not RFC 4918, so these two belong to this route only.
Kept as a named delta rather than folded into the DAV list, which is what made the old hand-written list read as 14 DAV
verbs when it was 12 plus 2.
*/
const BROWSER_PLANE_EXTRA_METHODS = ['POST', 'PATCH'];

/**
Methods that never carry a request body (the DAV plane's rule, not a second copy of it).
*/
const BODYLESS_METHODS = bodylessMethods();

/**
Forward a management request to a backend and relay the answer.

The router adds no interpretation here: the backend owns volume semantics, so its status, body, and content type are
returned verbatim. A transport failure becomes a 502 rather than an exception, because "the backend is unreachable"
is a real answer for a proxy.

A mutation carries `Origin: <the router's own origin>`: Durable-DAV rejects a `/user/*` mutation without a matching
`Origin`, and the browser's own `Origin` is never forwarded (it is the router's, which is the same value only when the
router is reached on its public origin).
*/
async function forwardToBackend(c: RouterContext, target: string, body: string | null): Promise<Response> {
  const request = c.req.raw;
  const headers = withRouterOrigin(markAsRouterRequest(forwardAuthHeaders(request)), request.method, routerOriginFor(c.env, request));
  const contentType = request.headers.get('Content-Type');
  if (contentType) headers.set('Content-Type', contentType);
  const method = request.method;
  const hasBody = !BODYLESS_METHODS.has(method) && body !== null;
  let res: Response;
  try {
    res = await fetchWithTimeout(
      new Request(target),
      { method, headers, redirect: 'manual', body: hasBody ? body : undefined },
      getProxyTimeoutMs(c.env),
    );
  } catch (error) {
    const isTimeout = isTimeoutError(error);
    logger.warn(
      `backend ${new URL(target).origin} ${isTimeout ? 'timed out' : 'unreachable'} for ${method}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return new Response(isTimeout ? 'Backend timed out' : 'Backend unreachable', { status: isTimeout ? 504 : 502 });
  }
  const text = await res.text().catch(() => '');
  return new Response(text, { status: res.status, headers: { 'Content-Type': res.headers.get('Content-Type') ?? 'application/json' } });
}

/**
The caller's account.

Throws rather than returning a fallback: `/user/*` is behind `userAuthentication`, so a missing account here is a wiring
error, and the alternative (an empty backend list) would render as "you have no backends" on a page whose owner does
have several.
*/
function authenticatedAccount(c: RouterContext): AuthenticatedAccount {
  const account = c.get('AuthenticatedAccount');
  if (!account) throw new NotFoundError('Not authenticated');
  return account;
}

/**
Single-bucket management proxies to the owning backend. `?backend=` (or `X-Backend`) disambiguates when several
backends exist; a lone backend is used implicitly, multiple without a selector is a 409.
*/
async function proxyOne(c: RouterContext, owner: string, volume: string, body: Record<string, unknown> | null): Promise<Response> {
  const account = authenticatedAccount(c);
  const service = resolveBackendService(getScope(c));
  const backend = selectBackend(await service.listBackends(account), explicitBackendSlug(c));
  const res = await forwardToBackend(
    c,
    joinBackendUrlWithoutSelector(
      backend.base_url,
      `/user/volumes/${encodeURIComponent(owner)}/${encodeURIComponent(volume)}`,
      new URL(c.req.raw.url).search,
    ),
    body === null ? null : JSON.stringify(body),
  );
  // Volume deletion changes future probe outcomes → evict the cached owner.
  if (c.req.raw.method === 'DELETE' && res.ok) {
    await invalidateCachedRoute(resolveKvCache(getScope(c)), owner, volume);
  }
  return res;
}

/**
Forward a browser-plane request (`/user/volumes/:owner/:volume/files/*`) to a backend as the DAV client it is, and
stream the answer back untouched.

The bucket browser is a WebDAV client, so this plane cannot use the JSON management forwarder above. Three headers carry
meaning here and none of them is `Accept`: `Depth` (RFC 4918 §9.1 makes an absent one `infinity`, so a folder listing
arrives holding the whole subtree), `Destination` (rewritten onto the backend origin, since the SPA builds it from the
router's own and the backend answers `502` for a cross-origin one), and `Overwrite`. The body is file bytes, so it is
streamed rather than read: `res.text()` decodes them as UTF-8 and corrupts every binary download.

`apps/api/AGENTS.md` records the three separate user-visible failures this split fixed; `test/api-routes.test.ts` →
*browser-plane subpath proxy* asserts each header and a byte-exact body, because a status-code assertion passes on a
request whose meaning was stripped.
*/
// `accessCredentials` is safe to turn on here and only here: the backend is picked from the *authenticated caller's own*
// registry (`listBackends(account)`), and `:owner` is a handle on that backend, not another user. A caller can never aim this
// plane at a backend somebody else registered.
async function forwardDavToBackend(c: RouterContext, target: string, backendBaseUrl: string): Promise<Response> {
  const request = c.req.raw;
  const headers = buildProxiedHeaders(request, new URL(request.url).origin, backendBaseUrl, { accessCredentials: true });
  // The one header the two planes deliberately disagree on, set individually rather than through `markAsRouterRequest`:
  // the WebDAV plane forwards the caller's own `User-Agent`, while this plane pins the router's marker because a backend
  // may already branch on it. `Accept` must *not* be pinned: this is a DAV request, and telling the backend to answer in
  // JSON is how a PROPFIND starts returning a `207` the client cannot parse.
  headers.set('User-Agent', ROUTER_USER_AGENT);
  // Credential and replication mutations on this wildcard are `/user/*` mutations on the backend, so they carry the
  // router's origin; the backend's file plane is exempt from its origin guard and ignores it.
  withRouterOrigin(headers, request.method, routerOriginFor(c.env, request));
  return forwardDavRequest(request, target, headers, getProxyTimeoutMs(c.env));
}

/**
Browser-plane + credential subpaths (`/files/*`, `/credentials/*`, …) proxy to the owning backend so the uniform WebUI
manages each backend through one shape. `/files/*` is a DAV client and goes through the DAV forwarder; the credential
subpaths ride the same faithful path, which costs them nothing (a JSON body is just another body) and keeps the two
planes from disagreeing about which headers carry meaning.
*/
async function proxySubpath(c: RouterContext): Promise<Response> {
  const account = authenticatedAccount(c);
  const service = resolveBackendService(getScope(c));
  const backend = selectBackend(await service.listBackends(account), explicitBackendSlug(c));
  const incomingUrl = new URL(c.req.raw.url);
  // The full path is preserved so the backend sees the same resource shape the caller asked for; only the router's own
  // selector is stripped.
  return forwardDavToBackend(
    c,
    joinBackendUrlWithoutSelector(backend.base_url, incomingUrl.pathname, incomingUrl.search),
    backend.base_url,
  );
}

/**
The `owner` a creation response names, if it names one.
*/
function ownerOfCreatedVolume(text: string): string | null {
  try {
    const created = JSON.parse(text) as { owner?: unknown };
    return typeof created.owner === 'string' && created.owner.trim() ? created.owner.trim() : null;
  } catch {
    return null;
  }
}

/**
Create a bucket on the selected backend (`?backend=` disambiguates).
*/
async function createVolume(c: RouterContext, body: Record<string, unknown>): Promise<Response> {
  const account = authenticatedAccount(c);
  const service = resolveBackendService(getScope(c));
  const backend = selectBackend(await service.listBackends(account), explicitBackendSlug(c));
  // The parsed body is re-serialized rather than streamed, so the request is replayable and `Content-Length` is
  // unambiguous. Volume creation payloads are small.
  const res = await forwardToBackend(c, joinBackendUrl(backend.base_url, '/user/volumes'), JSON.stringify(body));
  const text = await res.text().catch(() => '');
  if (res.ok) {
    // The created volume's owner is the WebDAV routing key, so cache it. A parse or write failure must not fail a creation
    // that already succeeded at the backend: the two are not reversible, and the routing key re-probes.
    const owner = ownerOfCreatedVolume(text);
    if (owner) await service.recordBackendUsername(account, backend.slug, owner);
  }
  // Relayed with its status and content type, unreshaped: the backend owns volume semantics.
  return new Response(text, { status: res.status, headers: { 'Content-Type': res.headers.get('Content-Type') ?? 'application/json' } });
}

/**
Fan out to every registered backend and aggregate what came back.

Fail-soft per backend by design: one Durable-DAV instance being down is the normal state of a self-hosted deployment,
and the dashboard must still show the buckets that are reachable. A per-backend failure becomes an entry in `backends[]`
with the upstream status, not an error response, so the client can tell "this backend refused me" from "the router could
not reach it".
*/
async function listVolumes(c: RouterContext): Promise<{ volumes: AggregatedVolumeJson[]; backends: BackendHealthJson[] }> {
  const account = authenticatedAccount(c);
  const onlySlug = explicitBackendSlug(c);
  const service = resolveBackendService(getScope(c));
  const all = await service.listBackends(account);
  const backends = onlySlug ? all.filter((b) => b.slug.toLowerCase() === onlySlug.toLowerCase()) : all;
  if (backends.length === 0) return { volumes: [], backends: [] };

  const timeoutMs = getProxyTimeoutMs(c.env);
  const settled = await Promise.allSettled(
    backends.map(async (b) => {
      const res = await fetchWithTimeout(
        new Request(joinBackendUrl(b.base_url, '/user/volumes')),
        { method: 'GET', headers: markAsRouterRequest(forwardAuthHeaders(c.req.raw)), redirect: 'manual' },
        timeoutMs,
      );
      if (!res.ok) {
        const snippet = truncateSnippet(await res.text().catch(() => ''), 200);
        // The upstream status rides along on the error so the aggregator can report it verbatim rather than flattening
        // every refusal to a 502.
        throw Object.assign(new Error(`backend ${b.slug} ${describeBackendFailure(res.status, snippet)}`), {
          backendSlug: b.slug,
          backendStatus: res.status,
        });
      }
      const data = (await res.json().catch(() => ({}))) as { volumes?: Array<Record<string, unknown>> };
      return { slug: b.slug, volumes: (data.volumes ?? []).map((v) => ({ ...v, backend: b.slug, backendBaseUrl: b.base_url })) };
    }),
  );

  const volumes: AggregatedVolumeJson[] = [];
  const status: BackendHealthJson[] = settled.map((result, i) => {
    const slug = backends[i].slug;
    if (result.status === 'fulfilled') {
      volumes.push(...(result.value.volumes as AggregatedVolumeJson[]));
      return { slug, ok: true, status: 200, replicaOf: backends[i].replica_of_slug ?? null };
    }
    const reason = result.reason as Error & { backendStatus?: number };
    const upstreamStatus = typeof reason?.backendStatus === 'number' ? reason.backendStatus : null;
    const fallback = isTimeoutError(reason) ? 504 : 502;
    const code = upstreamStatus ?? fallback;
    const message = reason instanceof Error ? reason.message : 'backend unreachable';
    logger.warn('backend fan-out failed', { slug, status: code, error: message.slice(0, 300) });
    return { slug, ok: false, status: code, error: message, replicaOf: backends[i].replica_of_slug ?? null };
  });
  return { volumes, backends: status };
}

/**
The bucket contract: the aggregated listing, creation and the three single-bucket proxies. The backend owns volume
semantics, so the proxies relay its status and body as-is.
*/
function registerVolumeContract(register: Register): void {
  register(volumesContract, {
    listVolumes: (_input, c) => listVolumes(c),
    createVolume: ({ body }, c) => createVolume(c, body),
    getVolume: ({ params }, c) => proxyOne(c, params.owner, params.volume, null),
    updateVolume: ({ params, body }, c) => proxyOne(c, params.owner, params.volume, body),
    deleteVolume: ({ params }, c) => proxyOne(c, params.owner, params.volume, null),
  });
}

/**
The subpath wildcard: a DAV proxy, not an endpoint, so it is a raw Hono route (custom verbs, a streamed body).

Derived from `SUPPORT_METHODS` rather than restated. The hand-written list this replaced had already drifted from the
shared constant, and the only symptom of that class of drift is a verb falling through to a 404, which is exactly what a
genuinely missing path returns too. `POST`/`PATCH` are the browser plane's own addition: the `/credentials/*` subpaths
this wildcard also carries are JSON management calls, not DAV verbs, so they are added explicitly and visibly.
*/
function registerVolumeSubpathProxy(hono: Hono<RouterEnv>): void {
  hono.on([...SUPPORT_METHODS, ...BROWSER_PLANE_EXTRA_METHODS], '/user/volumes/:owner/:volume/*', (c) => proxySubpath(c));
}

export { BROWSER_PLANE_EXTRA_METHODS, registerVolumeContract, registerVolumeSubpathProxy };
