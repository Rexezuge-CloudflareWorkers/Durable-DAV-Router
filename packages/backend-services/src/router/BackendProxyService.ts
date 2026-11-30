import { AppConfiguration } from '@durable-dav-router/backend-runtime/config';
import { stripTrailingSlashes } from '@durable-dav-router/shared/utils/Strip';

// Request headers forwarded verbatim to the backend. `content-length` is
// deliberately absent: the runtime recomputes it from the stream we hand it,
// and copying the inbound value desynchronizes it whenever the body is
// re-encoded. `host` is absent because the backend origin must be used.
const PASSTHROUGH_REQUEST_HEADERS = new Set([
  'authorization',
  'content-type',
  'depth',
  'overwrite',
  'destination',
  'range',
  'if',
  'lock-token',
  'timeout',
  'content-range',
  'accept',
  'accept-language',
  'cache-control',
  'if-match',
  'if-modified-since',
  'if-none-match',
  'if-unmodified-since',
  'cf-access-jwt-assertion',
  'cookie',
  'user-agent',
  'translate',
  'brief',
]);

// Response headers forwarded back to the client. `content-length` is excluded
// for the same reason as on the request side, and `content-encoding` is
// excluded because forwarding a body without its encoding header (or vice
// versa) yields a truncated or corrupt response.
const PASSTHROUGH_RESPONSE_HEADERS = new Set([
  'content-type',
  'content-range',
  'accept-ranges',
  'dav',
  'allow',
  'etag',
  'last-modified',
  'location',
  'date',
  'content-location',
  'lock-token',
  'www-authenticate',
  'cache-control',
  'expires',
  'ms-author-via',
  // Paged-listing metadata, on a `207` from a backend that pages
  // `Depth: 1`. Load-bearing rather than cosmetic: without these the SPA reads
  // the response as *unpaged* and slices the whole body itself, which silently
  // defeats the paging rather than failing loudly. A backend that does not
  // implement paging simply omits them, which is the version-skew fallback.
  'x-dav-page',
  'x-dav-page-limit',
  'x-dav-page-count',
]);

function stripSlashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === '/') start += 1;
  while (end > start && value[end - 1] === '/') end -= 1;
  return value.slice(start, end);
}

function joinBackendUrl(baseUrl: string, path: string): string {
  const normalized = path.startsWith('/') ? path : `/${path}`;
  return `${stripTrailingSlashes(baseUrl)}${normalized}`;
}

function rewriteDestinationForBackend(destination: string | null, routerOrigin: string, backendBaseUrl: string): string | null {
  if (!destination) return null;
  try {
    const destUrl = new URL(destination, routerOrigin);
    // Only rewrite same-router absolute URLs; cross-origin destinations pass through.
    // Strip the router `?backend=` selector so it never leaks to the backend.
    return destUrl.origin === routerOrigin ? joinBackendUrlWithoutSelector(backendBaseUrl, destUrl.pathname, destUrl.search) : destination;
  } catch {
    return destination;
  }
}

interface ProxiedHeaderOptions {
  /**
  Forward the caller's Cloudflare Access credentials (`Cookie`, `Cf-Access-*`) and a non-Basic `Authorization`.
  Off by default, which is the WebDAV protocol plane's rule: it authenticates with per-bucket Basic only, and the
  backend it reaches is chosen by a path segment any visitor can name, so an Access token forwarded there would be
  handed to whichever user registered that backend. Only the Access-authenticated browser plane
  (`/user/volumes/:owner/:volume/*`), whose backend is picked from the caller's *own* registry, turns it on.
  */
  accessCredentials?: boolean;
}

/**
Credentials that are Cloudflare Access's, never a bucket's: the session cookie and every `Cf-Access-*` header
(the JWT, a service token's id and secret).
*/
function isAccessCredentialHeader(lower: string): boolean {
  return lower === 'cookie' || lower.startsWith('cf-access-');
}

function buildProxiedHeaders(incoming: Request, routerOrigin: string, backendBaseUrl: string, options: ProxiedHeaderOptions = {}): Headers {
  const out = new Headers();
  incoming.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (!PASSTHROUGH_REQUEST_HEADERS.has(lower)) return;
    if (!options.accessCredentials) {
      if (isAccessCredentialHeader(lower)) return;
      // The bucket's own credential is Basic; anything else (a Bearer carrying an Access token) is not the backend's.
      if (lower === 'authorization' && !/^basic\s/i.test(value)) return;
    }
    if (lower === 'destination') {
      const rewritten = rewriteDestinationForBackend(value, routerOrigin, backendBaseUrl);
      if (rewritten) out.set('Destination', rewritten);
      return;
    }
    out.set(key, value);
  });
  return out;
}

function filterProxiedResponseHeaders(incoming: Headers): Headers {
  const out = new Headers();
  incoming.forEach((value, key) => {
    if (PASSTHROUGH_RESPONSE_HEADERS.has(key.toLowerCase())) out.set(key, value);
  });
  return out;
}

/**
The three fields routing needs from a backend.

Not `RouterBackendRow`. Routing reads nothing else, and typing these helpers as
the full row meant every caller that only had the shape it actually needed had
to assert it was the whole thing — which is a promise the type system then
cannot check and no reader can believe.
*/
interface RoutableBackend {
  /**
  Absent only on a row written before identities existed; the slug stands in.
  */
  id?: string;
  slug: string;
  base_url: string;
}

type BackendResolution =
  { kind: 'single'; backend: RoutableBackend } | { kind: 'not-found' } | { kind: 'ambiguous'; backends: RoutableBackend[] };

function resolveBackend(backends: RoutableBackend[], explicitSlug?: string | null): BackendResolution {
  // Trim before testing for presence: a whitespace-only selector is an absent
  // one, and treating it as a slug would answer 404 for a request that should
  // have been resolved by probing.
  const explicit = typeof explicitSlug === 'string' ? explicitSlug.trim() : '';
  if (explicit) {
    const match = backends.find((b) => b.slug.toLowerCase() === explicit.toLowerCase());
    return match ? { kind: 'single', backend: match } : { kind: 'not-found' };
  }
  if (backends.length === 0) return { kind: 'not-found' };
  return backends.length === 1 ? { kind: 'single', backend: backends[0] } : { kind: 'ambiguous', backends };
}

async function fetchWithTimeout(input: RequestInfo, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // `redirect: 'manual'` is forced after the spread, not defaulted: a backend is a user-registered origin, so a
    // 3xx must never be followed to another host (with the caller's credentials attached) by whichever call site
    // forgot to ask. The redirect is relayed to the client as-is, which decides for itself.
    return await fetch(input, { ...init, redirect: 'manual', signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function getProxyTimeoutMs(env: unknown): number {
  try {
    return AppConfiguration.fromEnv(env).getBackendFetchTimeoutMs();
  } catch {
    return 8000;
  }
}

function stripBackendSelector(search: string): string {
  if (!search) return '';
  // Surgical removal rather than a `URLSearchParams` round trip. Re-encoding
  // would reorder parameters and normalize `%20` to `+`, which silently
  // mangles signature-bearing query strings (Cloudflare Access signed URLs,
  // S3/R2 presigned URLs) that a backend may require.
  const raw = search.startsWith('?') ? search.slice(1) : search;
  const kept = raw.split('&').filter((pair) => pair.length > 0 && !/^backend=/i.test(pair) && pair.toLowerCase() !== 'backend');
  return kept.length > 0 ? `?${kept.join('&')}` : '';
}

function joinBackendUrlWithoutSelector(baseUrl: string, pathname: string, search: string): string {
  return joinBackendUrl(baseUrl, `${pathname}${stripBackendSelector(search)}`);
}

/**
Methods that never carry a request body.

One definition for both proxy planes. `OPTIONS` belongs here because it is a
`SUPPORT_METHODS` member and a capability probe — the JSON management forwarder
in `apps/api` carried a two-element copy of this set that omitted it, and two
implementations of one question is how the copies drift.
*/
const BODYLESS_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

function bodylessMethods(): ReadonlySet<string> {
  return BODYLESS_METHODS;
}

function truncateSnippet(value: string, max = 200): string {
  const flat = value.replaceAll(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function describeBackendFailure(status: number, bodySnippet: string): string {
  const snippet = bodySnippet ? ` — ${truncateSnippet(bodySnippet)}` : '';
  if (status >= 520 && status <= 527) {
    return (
      `backend responded ${status} (Cloudflare could not reach the backend origin; ` +
      `verify baseUrl DNS/TLS, backend deployment is running, and Access/firewall allows Worker egress)${snippet}`
    );
  }
  if ([301, 302, 303, 307, 308].includes(status)) {
    return (
      `backend responded ${status} (redirect — often a Cloudflare Access login redirect; ` +
      `check backend Access policy and forwarded Cf-Access-Jwt-Assertion/Cookie)${snippet}`
    );
  }
  return status === 401 || status === 403
    ? `backend responded ${status} (backend rejected router credentials; ` +
        `check Access JWT audience and forwarded Authorization/Cookie)${snippet}`
    : `backend responded ${status}${snippet}`;
}

/**
`new URL` for log output, where a malformed base must not throw.
*/
function safeUrl(target: string): { origin: string; pathname: string } {
  try {
    const parsed = new URL(target);
    return { origin: parsed.origin, pathname: parsed.pathname };
  } catch {
    return { origin: 'unknown', pathname: target };
  }
}

export {
  BODYLESS_METHODS,
  bodylessMethods,
  PASSTHROUGH_REQUEST_HEADERS,
  PASSTHROUGH_RESPONSE_HEADERS,
  joinBackendUrl,
  joinBackendUrlWithoutSelector,
  stripBackendSelector,
  describeBackendFailure,
  truncateSnippet,
  rewriteDestinationForBackend,
  buildProxiedHeaders,
  filterProxiedResponseHeaders,
  resolveBackend,
  fetchWithTimeout,
  getProxyTimeoutMs,
  stripSlashes,
  safeUrl,
};
export type { BackendResolution, RoutableBackend };

export { stripTrailingSlashes } from '@durable-dav-router/shared/utils/Strip';
