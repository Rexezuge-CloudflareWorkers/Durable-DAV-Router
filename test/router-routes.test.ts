import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { ENV, call, fakeContext, fakeDb, installRouterFetchStub, stubApp, stubs } from './helpers/routerHarness';

installRouterFetchStub();

beforeEach(() => {
  stubs.fetch.mockImplementation(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
    if (url.endsWith('/health')) return Response.json({ ok: true }, { status: 200 });
    return url.endsWith('/user/volumes')
      ? Response.json({ volumes: [{ owner: 'test', name: 'photos', isPrivate: true, fullName: 'test/photos', href: '/test/photos' }] })
      : new Response('not found', { status: 404 });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('backend + aggregated volume routes', () => {
  it('rejects backend creation without slug/baseUrl', async () => {
    const { db } = fakeDb();
    const { routes } = stubApp();
    const res = await call(
      routes,
      'POST /user/backends',
      fakeContext({ method: 'POST', url: 'https://router.example.com/user/backends', env: { ...ENV, DB: db }, body: {} }),
    );
    expect(res.status).toBe(400);
  });

  it('creates, reads, patches, and deletes a backend', async () => {
    const { db } = fakeDb();
    const { routes } = stubApp();
    const env = { ...ENV, DB: db };
    const created = await call(
      routes,
      'POST /user/backends',
      fakeContext({
        method: 'POST',
        url: 'https://router.example.com/user/backends',
        env,
        body: { slug: 'office', baseUrl: 'https://backend.example.com', displayName: 'Office' },
      }),
    );
    expect(created.status).toBe(201);
    const list = await call(routes, 'GET /user/backends', fakeContext({ url: 'https://router.example.com/user/backends', env }));
    expect(list.status).toBe(200);
    expect(((await list.json()) as { backends: unknown[] }).backends).toHaveLength(1);
    const one = await call(
      routes,
      'GET /user/backends/:slug',
      fakeContext({ url: 'https://router.example.com/user/backends/office', env, params: { slug: 'office' } }),
    );
    expect(one.status).toBe(200);
    const missing = await call(
      routes,
      'GET /user/backends/:slug',
      fakeContext({ url: 'https://router.example.com/user/backends/ghost', env, params: { slug: 'ghost' } }),
    );
    expect(missing.status).toBe(404);
    const patched = await call(
      routes,
      'PATCH /user/backends/:slug',
      fakeContext({
        method: 'PATCH',
        url: 'https://router.example.com/user/backends/office',
        env,
        params: { slug: 'office' },
        body: { displayName: 'HQ' },
      }),
    );
    expect(patched.status).toBe(200);
    const deleted = await call(
      routes,
      'DELETE /user/backends/:slug',
      fakeContext({ method: 'DELETE', url: 'https://router.example.com/user/backends/office', env, params: { slug: 'office' } }),
    );
    expect(deleted.status).toBe(200);
  });

  it('leaves the route cache alone when a backend is edited or removed', async () => {
    // A `PATCH`/`DELETE` used to purge every `davRoute` key in the namespace —
    // every user's, not this backend's — costing one delete per cached route on
    // a single settings-page save, against 1,000 deletes per day on the free
    // plan. The `davRoute` lookaside revalidates each entry against D1 before
    // forwarding, so an edited `base_url` or a removed backend is caught on the
    // next request instead.
    const { db } = fakeDb();
    const { routes } = stubApp();
    const store = new Map([
      ['davRoute:v1:alice:photos', '{"backendId":"1"}'],
      ['davRoute:v1:bob:archive', '{"backendId":"2"}'],
    ]);
    const kv = {
      store,
      get: (key: string) => Promise.resolve(store.get(key) ?? null),
      put: (key: string, value: string) => {
        store.set(key, value);
        return Promise.resolve();
      },
      delete: (key: string) => {
        store.delete(key);
        return Promise.resolve(true);
      },
      list: (options: { prefix: string }) =>
        Promise.resolve({
          keys: [...store.keys()].filter((n) => n.startsWith(options.prefix)).map((name) => ({ name })),
          list_complete: true,
        }),
    };
    const env = { ...ENV, DB: db, CACHE: kv };
    await call(
      routes,
      'POST /user/backends',
      fakeContext({
        method: 'POST',
        url: 'https://router.example.com/user/backends',
        env,
        body: { slug: 'office', baseUrl: 'https://backend.example.com' },
      }),
    );
    const patched = await call(
      routes,
      'PATCH /user/backends/:slug',
      fakeContext({
        method: 'PATCH',
        url: 'https://router.example.com/user/backends/office',
        env,
        params: { slug: 'office' },
        body: { baseUrl: 'https://moved.example.com' },
      }),
    );
    expect(patched.status).toBe(200);
    const deleted = await call(
      routes,
      'DELETE /user/backends/:slug',
      fakeContext({ method: 'DELETE', url: 'https://router.example.com/user/backends/office', env, params: { slug: 'office' } }),
    );
    expect(deleted.status).toBe(200);
    expect([...store.keys()].sort()).toEqual(['davRoute:v1:alice:photos', 'davRoute:v1:bob:archive']);
  });

  it('fans out aggregated volumes', async () => {
    const { db } = fakeDb();
    const { routes } = stubApp();
    const env = { ...ENV, DB: db };
    await call(
      routes,
      'POST /user/backends',
      fakeContext({
        method: 'POST',
        url: 'https://router.example.com/user/backends',
        env,
        body: { slug: 'office', baseUrl: 'https://backend.example.com' },
      }),
    );
    const agg = await call(routes, 'GET /user/volumes', fakeContext({ url: 'https://router.example.com/user/volumes', env }));
    expect(agg.status).toBe(200);
    const body = (await agg.json()) as { volumes: Array<{ backend?: string }>; backends: unknown[] };
    expect(body.volumes[0]?.backend).toBe('office');
  });

  it('returns 409 when several backends match without selector', async () => {
    const { db } = fakeDb();
    const { routes } = stubApp();
    const env = { ...ENV, DB: db };
    for (const slug of ['a', 'b']) {
      await call(
        routes,
        'POST /user/backends',
        fakeContext({
          method: 'POST',
          url: 'https://router.example.com/user/backends',
          env,
          body: { slug, baseUrl: `https://${slug}.example.com` },
        }),
      );
    }
    const res = await call(
      routes,
      'GET /user/volumes/:owner/:volume',
      fakeContext({ url: 'https://router.example.com/user/volumes/test/photos', env, params: { owner: 'test', volume: 'photos' } }),
    );
    expect(res.status).toBe(409);
    const create = await call(
      routes,
      'POST /user/volumes',
      fakeContext({ method: 'POST', url: 'https://router.example.com/user/volumes', env, body: { owner: 'test', name: 'x' } }),
    );
    expect(create.status).toBe(409);
  });
});
