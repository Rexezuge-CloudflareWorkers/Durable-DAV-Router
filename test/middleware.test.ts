import { describe, expect, it } from 'vitest';
import { RATE_LIMIT_DEFS } from '../apps/api/src/workers/rateLimitConfig';
import { ENV, ORIGIN, call, fakeContext, fakeDb, installRouterFetchStub, stubApp } from './helpers/routerHarness';

installRouterFetchStub();

/**
 * Security headers, as the kit's `createApiApp` applies them: on every response (a 401, a 404, a 429 included), `no-store`
 * on `/user/*`, the strict CSP on the HTML shell only. The kit owns the middleware, so this asserts what the router wired
 * up (`sensitivePaths`, the shell) rather than the kit's own unit tests.
 */
describe('security headers', () => {
  const get = async (path: string, init: RequestInit = {}, env: Record<string, unknown> = ENV) => {
    const { routes } = stubApp();
    const { db } = fakeDb();
    return call(routes, `GET ${path}`, fakeContext({ env: { ...env, DB: db }, headers: init.headers as Record<string, string> | undefined }));
  };

  it('sets every baseline header, even on an error', async () => {
    const res = await get('/nowhere/at/all/not-dav-plane', {}, { ...ENV, ENVIRONMENT: 'production' });
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('x-request-id')).toBeTruthy();
  });

  it('adds a strict CSP to the HTML shell and not to JSON', async () => {
    const html = await get('/', { headers: { Accept: 'text/html' } });
    const csp = html.headers.get('content-security-policy') ?? '';
    expect(csp).toMatch(/default-src 'self'/);
    expect(csp).toContain("frame-ancestors 'none'");
    // The kit's policy admits no inline script and no eval: the SPA shell carries only a module script.
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(csp).not.toMatch(/'unsafe-eval'/);
    const json = await get('/user/me');
    expect(json.headers.get('content-security-policy')).toBeNull();
  });

  it('marks /user/* no-store, on a failure too, and leaves the volume plane cacheable', async () => {
    expect((await get('/user/me')).headers.get('cache-control')).toBe('no-store');
    // A 401 is still a `/user/*` response, so it is not cacheable either.
    const unauthenticated = await get('/user/me', {}, { ENVIRONMENT: 'production', TEAM_DOMAIN: 'https://t.example.com', POLICY_AUD: 'a' });
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get('cache-control')).toBe('no-store');
    expect((await get('/health')).headers.get('cache-control')).toBeNull();
  });

  it('sends HSTS over HTTPS', async () => {
    expect((await get('/user/me')).headers.get('strict-transport-security')).toMatch(/max-age=\d+/);
  });
});

describe('rate limit table', () => {
  it('ships only valid definitions with unique key prefixes, so buckets cannot collide', () => {
    for (const def of RATE_LIMIT_DEFS) {
      expect(def.windowMs, def.keyPrefix).toBeGreaterThan(0);
      expect(def.max, def.keyPrefix).toBeGreaterThan(0);
    }
    const prefixes = RATE_LIMIT_DEFS.map((d) => d.keyPrefix);
    expect(new Set(prefixes).size).toBe(prefixes.length);
  });

  it('limits backend registration, the endpoint that creates an outbound destination', () => {
    // Omitting this is what left registration unlimited: each accepted request also triggers a health probe from Worker egress.
    const create = RATE_LIMIT_DEFS.find((d) => d.path === '/user/backends');
    expect(create).toBeDefined();
    expect(create?.max).toBeLessThanOrEqual(20);
  });

  it('keys the anonymous WebDAV plane on the connecting address, before authentication, and never charges /user/*', () => {
    const dav = RATE_LIMIT_DEFS.find((d) => d.keyPrefix === 'webdav');
    expect(dav?.key).toBe('ip');
    expect(dav?.exclude).toContain('/user/');
  });
});

describe('rate limiting through the worker', () => {
  it('answers 429 with Retry-After on /user/backends past its budget, in the canonical envelope', async () => {
    const { routes } = stubApp();
    const { db } = fakeDb();
    const statuses: number[] = [];
    let limited: Response | undefined;
    for (let i = 0; i < 40; i += 1) {
      const res = await call(routes, 'GET /user/backends', fakeContext({ env: { ...ENV, DB: db }, url: `${ORIGIN}/user/backends` }));
      statuses.push(res.status);
      if (res.status === 429) limited ??= res;
    }
    expect(statuses).toContain(429);
    expect(limited?.headers.get('Retry-After')).toMatch(/^\d+$/);
    expect(await limited?.json()).toMatchObject({ Exception: { Type: 'RateLimited' } });
  });

  it('gives a different caller its own budget', async () => {
    const { routes } = stubApp();
    const { db } = fakeDb();
    for (let i = 0; i < 40; i += 1) await call(routes, 'GET /user/backends', fakeContext({ env: { ...ENV, DB: db } }));
    const other = await call(routes, 'GET /user/backends', fakeContext({ env: { ...ENV, DB: db }, email: 'other@example.com' }));
    expect(other.status).toBe(200);
  });
});
