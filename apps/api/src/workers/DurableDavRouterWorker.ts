import { AbstractEntrypointWorker, createLogger } from '@rexezuge/runtime';
import { isD1DailyLimitError } from '@rexezuge/d1';
import { DEFAULT_ALLOWED_METHODS } from '@rexezuge/http';
import { createApiApp } from '@rexezuge/http/hono';
import type { ApiApp as KitApiApp, RawRoutes } from '@rexezuge/http/hono';
import { AppConfiguration } from '@durable-dav-router/backend-runtime/config';
import { AmbiguousBackendError } from '@durable-dav-router/backend-services/router';
import { SUPPORT_METHODS, applyCors } from '@durable-dav-router/webdav';
import { SPA_HTML } from '@/generated/spa-shell';
import { scopeMiddleware, userAuthentication } from '@/middleware';
import type { RouterVariables } from '@/requestContext';
import { BROWSER_FILES_PLANE, DAV_ERROR_SHAPE, DAV_MAX_BODY_BYTES, isDavBodyPath } from './davPlane';
import { RATE_LIMIT_DEFS } from './rateLimitConfig';
import { registerBackendRoutes } from './routes/BackendRoutes';
import { registerRouterDavProxyRoutes } from './routes/RouterDavProxyRoutes';
import { registerUserProfileRoutes } from './routes/UserRoutes';
import { registerVolumeContract, registerVolumeSubpathProxy } from './routes/AggregatedVolumeRoutes';

const REPOSITORY = 'Rexezuge-CloudflareWorkers/Durable-DAV-Router';

function acceptsHtml(request: Request): boolean {
  return (request.headers.get('Accept') ?? '').includes('text/html');
}

class DurableDavRouterWorker extends AbstractEntrypointWorker {
  protected readonly app: KitApiApp<Env, RouterVariables>;
  // Configuration problems are silent at runtime (a bad numeric var falls back to its default, an auth bypass in production
  // authenticates everyone as one identity), so they are reported exactly once per isolate, not per request.
  private configChecked = false;

  constructor() {
    super();

    this.app = createApiApp<Env, RouterVariables>({
      logger: (env) => createLogger('api', REPOSITORY, env),
      // `/user/*` JSON carries account data and bucket listings; the WebDAV plane's responses are the backend's own.
      sensitivePaths: ['/user/'],
      errors: {
        dailyLimit: isD1DailyLimitError,
        // An ambiguous `?backend=` selector names the candidate slugs, which the client needs but the message must not
        // absorb. The kit's error options have no slot for an application payload, so the one typed error that carries
        // one is answered here, in the same envelope; everything else falls through to the kit's mapper.
        toResponse: (error, status) =>
          error instanceof AmbiguousBackendError
            ? Response.json({ Exception: { Type: error.type, Message: error.message }, ...error.details }, { status })
            : undefined,
        // A WebDAV client parses `DAV:error` XML (RFC 4918 section 16), so a rejection the kit answers on the protocol
        // plane (405, 413, 429, the error boundary) is XML too. An error relayed from a backend never reaches the kit:
        // it is the backend's own response, untouched. `/user/*` keeps the JSON envelope.
        shapes: [DAV_ERROR_SHAPE],
      },
      hardening: {
        // The family's JSON verbs plus WebDAV's. A verb outside the list is a 405 before routing; a verb in it that the
        // protocol plane does not serve (`POST`, `PATCH`) still gets the plane's own 405 with the DAV `Allow` header.
        methods: [...new Set([...DEFAULT_ALLOWED_METHODS, ...SUPPORT_METHODS])],
        // JSON everywhere is capped at 1 MiB; only the two planes that carry file bytes take the device-sized ceiling.
        // The router forwards those bodies unparsed.
        // TODO(sdk): the kit's body cap counts a body with no `Content-Length` (or with `Transfer-Encoding`) by buffering
        // it whole before routing, so a chunked upload on these planes is held in isolate memory instead of streaming to
        // the backend. A declared `Content-Length` streams through untouched. Proposed fix: replace the buffer with a
        // counting TransformStream that errors the stream past the ceiling, keeping the 413 for the declared-length case.
        maxBodyBytes: { default: 1_048_576, paths: [{ match: isDavBodyPath, maxBytes: DAV_MAX_BODY_BYTES }] },
        // The protocol plane (`/:owner/:volume/*`) is outside `/user/*`, so neither CSRF guard covers it: it authenticates
        // with per-bucket Basic credentials forwarded verbatim, never an ambient cookie. The SPA's file browser
        // (`/user/volumes/:owner/:volume/files/*`) is Access-cookie authenticated, so its ORIGIN guard stays on; only the
        // content-type guard is lifted there, because uploads carry the file's own type and PROPFIND carries XML.
        // TODO(sdk): `contentType.allowByPath` takes no wildcard, so an arbitrary-type upload plane needs `exclude`.
        contentType: { paths: ['/user/*'], exclude: [BROWSER_FILES_PLANE] },
        origin: { paths: ['/user/*'] },
      },
      rateLimits: [...RATE_LIMIT_DEFS],
      hooks: {
        beforeAuth: [
          scopeMiddleware,
          // A CORS preflight is answered before authentication: preflights carry no credentials by design, so requiring
          // auth here can only break clients. It answers *only* preflights: a Fetch-spec preflight carries
          // `Access-Control-Request-Method`, a WebDAV client sends at most `Origin`. `OPTIONS` is also a DAV method, so
          // answering every one would swallow the RFC 4918 section 9.1 capability probe with a `204` and no `DAV:` header;
          // anything else falls through to the proxy, which forwards the backend's own `DAV:`/`Allow:`.
          async (c, next) =>
            c.req.method === 'OPTIONS' && c.req.header('Access-Control-Request-Method')
              ? applyCors(new Response(null, { status: 204 }), c.req.raw)
              : next(),
        ],
      },
      auth: {
        '/user/*': userAuthentication(),
        // The generated OpenAPI document describes the management surface; it is no more public than that surface.
        '/docs': userAuthentication(),
        '/openapi.json': userAuthentication(),
      },
      routes: (_app, raw) => {
        type Register = RawRoutes<Env, RouterVariables>['registerContract'];
        const routes = raw.hono;
        const registerContract: Register = (contract, handlers) => raw.registerContract(contract, handlers);
        routes.get('/health', (c) => c.json({ ok: true, service: 'durable-dav-router' }));

        // Web SPA shell (the Vite build embeds `apps/web/dist/index.html` into `apps/api/src/generated/spa-shell.ts`). No
        // profile shell: usernames are per-backend, the router has no global user pages. `/:owner/:volume` below serves
        // VolumeView for browsers.
        for (const path of ['/', '/new', '/backends/new', '/settings']) routes.get(path, (c) => c.html(SPA_HTML));

        registerUserProfileRoutes(registerContract);
        registerBackendRoutes(registerContract);
        registerVolumeContract(registerContract);
        registerVolumeSubpathProxy(routes);

        // Volume-root content negotiation: browser document navigations (`Accept: text/html`) get the SPA shell, whose
        // VolumeView drives subpaths client-side via `?backend=&path=`; WebDAV and file clients (`Accept: */*`, `Depth`, …)
        // fall through to the backend proxy below. Registered after `/user/*` so API JSON responses always win.
        routes.use('/:owner/:volume', async (c, next) => {
          if (c.req.method === 'GET' && acceptsHtml(c.req.raw)) return c.html(SPA_HTML);
          await next();
        });
        registerRouterDavProxyRoutes(routes);
      },
    });
  }

  protected async onRequest(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (!this.configChecked) {
      this.configChecked = true;
      const logger = createLogger('config', REPOSITORY, env);
      try {
        for (const warning of AppConfiguration.fromEnv(env).validate()) logger.warn(warning);
      } catch (error) {
        logger.error('configuration validation failed', error instanceof Error ? error.name : typeof error);
      }
    }
    return this.app.fetch(request, env, ctx);
  }
}

export { DurableDavRouterWorker };
