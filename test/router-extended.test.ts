import { describe, expect, it, vi } from 'vitest';
import { RouterBackendDAO } from '@durable-dav-router/backend-data/dao';
import type { RouterBackendRow } from '@durable-dav-router/backend-data/dao';
import type { D1Queryable } from '@rexezuge/d1';
import { BackendService } from '@durable-dav-router/backend-services/router';
import {
  buildProxiedHeaders,
  filterProxiedResponseHeaders,
  getProxyTimeoutMs,
  stripSlashes,
  stripTrailingSlashes,
} from '@durable-dav-router/backend-services/router';
import { AppConfiguration } from '@durable-dav-router/backend-runtime/config';
import { Tokens, createRequestScope } from '@durable-dav-router/backend-services/composition';

/**
Minimal D1 double for `RouterBackendDAO`.

Ownership predicates match **exactly**, on the column the real statement uses
(`owner_user_id` for the id-keyed reads, `owner_email` nowhere). The DAOs
lowercase the *parameter* rather than the column precisely so the comparison
stays exact — a double that lowercased both sides would let a wrong predicate
look correct, which is how a `lower(col) = lower(?)` survived a full suite
before the query plan caught it. The integration suite asserts the plans.
*/
function fakeDb(): D1Queryable {
  const store = new Map<string, RouterBackendRow>();
  return {
    prepare(query: string) {
      const state: { sql: string; values: unknown[] } = { sql: query, values: [] };
      const stmt = {
        bind(...values: unknown[]) {
          state.values = values;
          return stmt;
        },
        async first<T>(): Promise<T | null> {
          const [v0, v1] = state.values as string[];
          if (state.sql.includes('slug_ci = ?')) {
            const found = [...store.values()].find((r) => r.owner_user_id === v0 && r.slug_ci === v1);
            return (found ?? null) as T | null;
          }
          if (state.sql.includes('WHERE id = ?')) {
            return (store.get(v0) ?? null) as T | null;
          }
          if (state.sql.includes('replica_of_slug = ?')) {
            const n = [...store.values()].filter((r) => r.owner_user_id === v0 && r.replica_of_slug === v1).length;
            return { cnt: n } as T;
          }
          if (state.sql.includes('COUNT(*)')) {
            const n = [...store.values()].filter((r) => r.owner_user_id === v0).length;
            return { cnt: n } as T;
          }
          return null;
        },
        async all<T>(): Promise<{ results: T[] }> {
          const [v0] = state.values as [string];
          if (state.sql.includes('backend_username_ci = ?')) {
            const results = [...store.values()].filter((r) => r.backend_username_ci === v0);
            return { results: results as T[] };
          }
          const results = [...store.values()].filter((r) => r.owner_user_id === v0);
          return { results: results as T[] };
        },
        async run(): Promise<{ success: boolean; meta?: { changes?: number } }> {
          if (state.sql.startsWith('INSERT INTO router_backends')) {
            const values = state.values as [string, string, string, string, string, string, string | null, string | null, number, number];
            const id = values[0];
            const ownerEmail = values[1];
            const ownerUserId = values[2];
            const slug = values[3];
            const slugCi = values[4];
            const baseUrl = values[5];
            const displayName = values[6];
            const replicaOf = values[7];
            const createdAt = values[8];
            const updatedAt = values[9];
            store.set(id, {
              id,
              owner_email: ownerEmail,
              owner_user_id: ownerUserId,
              slug,
              slug_ci: slugCi,
              base_url: baseUrl,
              display_name: displayName,
              created_at: createdAt,
              updated_at: updatedAt,
              last_seen_at: null,
              last_status: null,
              backend_username: null,
              backend_username_ci: null,
              replica_of_slug: replicaOf ?? null,
            });
            return { success: true, meta: { changes: 1 } };
          }
          if (state.sql.startsWith('UPDATE router_backends')) {
            if (state.sql.includes('replica_of_slug = NULL')) {
              const [, ownerUserId, parentSlug] = state.values as [number, string, string];
              for (const row of store.values()) {
                if (row.owner_user_id === ownerUserId && row.replica_of_slug === parentSlug) row.replica_of_slug = null;
              }
              return { success: true, meta: { changes: 1 } };
            }
            const id = String(state.values.at(-1));
            const cur = store.get(id);
            if (cur) {
              store.set(id, { ...cur, updated_at: Date.now() });
            }
            return { success: true, meta: { changes: 1 } };
          }
          if (state.sql.startsWith('DELETE FROM router_backends')) {
            store.delete(String(state.values[0]));
            return { success: true, meta: { changes: 1 } };
          }
          return { success: true, meta: { changes: 0 } };
        },
      };
      return stmt;
    },
  };
}

describe('RouterBackendDAO', () => {
  it('creates and reads backends back by account key', async () => {
    const dao = new RouterBackendDAO(fakeDb());
    await dao.create({
      id: '1',
      owner: { userId: 'usr_1', anchorEmail: 'User@Example.com' },
      slug: 'Office',
      baseUrl: 'https://b.example.com',
      displayName: null,
      replicaOf: null,
      now: 7,
    });
    // The anchor is stored lowercased (it is both an FK target and part of the
    // uniqueness constraint), and the slug is matched on its case-folded form.
    await expect(dao.getByOwnerSlug('usr_1', 'OFFICE')).resolves.toMatchObject({ slug: 'Office', owner_email: 'user@example.com' });
    await expect(dao.getById('1')).resolves.toMatchObject({ base_url: 'https://b.example.com' });
    await expect(dao.countByOwnerUserId('usr_1')).resolves.toBe(1);
    await expect(dao.listByOwnerUserId('usr_1')).resolves.toHaveLength(1);
    await dao.deleteById('1');
    await expect(dao.getById('1')).resolves.toBeNull();
  });

  it('scopes every owner-scoped read to the account, not the address', async () => {
    // Two accounts, two different anchors, one shared sign-in address. Nothing
    // here may be decided by an address: `owner_email` is a frozen anchor that
    // is 1:1 with the id, and the id is what ownership means.
    const dao = new RouterBackendDAO(fakeDb());
    await dao.create({
      id: 'a',
      owner: { userId: 'usr_a', anchorEmail: 'alice@corp.com' },
      slug: 'x',
      baseUrl: 'https://a.example.com',
      displayName: null,
      replicaOf: null,
      now: 1,
    });
    await dao.create({
      id: 'b',
      owner: { userId: 'usr_b', anchorEmail: 'bob@corp.com' },
      slug: 'x',
      baseUrl: 'https://b.example.com',
      displayName: null,
      replicaOf: null,
      now: 1,
    });
    await expect(dao.listByOwnerUserId('usr_a')).resolves.toHaveLength(1);
    await expect(dao.listByOwnerUserId('usr_a')).resolves.toMatchObject([{ id: 'a' }]);
    await expect(dao.getByOwnerSlug('usr_a', 'x')).resolves.toMatchObject({ id: 'a' });
    await expect(dao.getByOwnerSlug('usr_b', 'x')).resolves.toMatchObject({ id: 'b' });
  });

  it('stores the replica link, counts children and promotes them with one UPDATE', async () => {
    const dao = new RouterBackendDAO(fakeDb());
    const owner = { userId: 'usr_1', anchorEmail: 'user@example.com' };
    await dao.create({ id: 'live', owner, slug: 'live', baseUrl: 'https://live.example.com', displayName: null, replicaOf: null, now: 1 });
    for (const [id, slug] of [
      ['r1', 'r-1'],
      ['r2', 'r-2'],
    ]) {
      await dao.create({ id, owner, slug, baseUrl: `https://${slug}.example.com`, displayName: null, replicaOf: 'live', now: 1 });
    }
    // The DAO lowercases the parameter, never the column.
    await expect(dao.countReplicasByParent('usr_1', 'LIVE')).resolves.toBe(2);
    await dao.clearReplicaOfForParent('usr_1', 'live', 2);
    await expect(dao.countReplicasByParent('usr_1', 'live')).resolves.toBe(0);
    await expect(dao.getById('r1')).resolves.toMatchObject({ replica_of_slug: null });
    await expect(dao.getById('r2')).resolves.toMatchObject({ replica_of_slug: null });
    // Unrelated rows are untouched.
    await expect(dao.getById('live')).resolves.toMatchObject({ replica_of_slug: null });
  });
});

describe('BackendService extended', () => {
  const account = { id: 'usr_u', email: 'u@e.com', anchorEmail: 'u@e.com', username: null };

  it('rejects invalid slug and baseUrl', async () => {
    const svc = new BackendService({ DB: fakeDb() });
    await expect(svc.createBackend({ owner: account, slug: '-bad-', baseUrl: 'https://b.example.com' })).rejects.toThrow();
    await expect(svc.createBackend({ owner: account, slug: 'ok', baseUrl: 'https://b.example.com/sub' })).rejects.toThrow();
    await expect(svc.createBackend({ owner: account, slug: 'ok', baseUrl: 'notaurl' })).rejects.toThrow();
  });

  it('gets, lists, updates, and deletes', async () => {
    const svc = new BackendService({ DB: fakeDb() });
    await svc.createBackend({ owner: account, slug: 'a', baseUrl: 'https://a.example.com', displayName: 'A' });
    await expect(svc.getBackend(account, 'a')).resolves.toMatchObject({ slug: 'a' });
    await expect(svc.getBackend(account, 'missing')).rejects.toThrow();
    await expect(svc.listBackends(account)).resolves.toHaveLength(1);
    await svc.deleteBackend(account, 'a');
    await expect(svc.listBackends(account)).resolves.toHaveLength(0);
  });

  it('keeps a backend reachable after the account changes its sign-in address', async () => {
    // The regression this whole change exists to prevent. `owner_email` is the
    // frozen anchor and `owner_user_id` the identity, so moving `email` must
    // change nothing an owner-scoped read depends on.
    const svc = new BackendService({ DB: fakeDb() });
    const before = { id: 'usr_u', email: 'old@e.com', anchorEmail: 'u@e.com', username: null };
    await svc.createBackend({ owner: before, slug: 'office', baseUrl: 'https://a.example.com' });
    const after = { id: 'usr_u', email: 'new@e.com', anchorEmail: 'u@e.com', username: null };
    await expect(svc.listBackends(after)).resolves.toHaveLength(1);
    await expect(svc.getBackend(after, 'office')).resolves.toMatchObject({ slug: 'office' });
  });

  it('does not leak another account’s backends across a shared sign-in address', async () => {
    const svc = new BackendService({ DB: fakeDb() });
    await svc.createBackend({
      owner: { id: 'usr_a', email: 'shared@e.com', anchorEmail: 'alice@e.com', username: null },
      slug: 'a',
      baseUrl: 'https://a.example.com',
    });
    await svc.createBackend({
      owner: { id: 'usr_b', email: 'shared@e.com', anchorEmail: 'bob@e.com', username: null },
      slug: 'b',
      baseUrl: 'https://b.example.com',
    });
    // Same `email`, different accounts. Ownership is decided by id.
    const asAlice = { id: 'usr_a', email: 'shared@e.com', anchorEmail: 'alice@e.com', username: null };
    await expect(svc.listBackends(asAlice)).resolves.toMatchObject([{ slug: 'a' }]);
  });

  it('recordProbe tolerates unknown slugs', async () => {
    const svc = new BackendService({ DB: fakeDb() });
    await expect(svc.recordProbe(account, 'ghost', 200)).resolves.toBeUndefined();
  });
});

describe('proxy header helpers', () => {
  it('strips slashes', () => {
    expect(stripTrailingSlashes('https://b.example.com///')).toBe('https://b.example.com');
    expect(stripSlashes('//a/b//')).toBe('a/b');
  });

  it('forwards allowlisted headers and rewrites Destination', () => {
    const req = new Request('https://router.example.com/a/b', {
      method: 'MOVE',
      headers: {
        Authorization: 'Basic eA==',
        Depth: 'infinity',
        Destination: 'https://router.example.com/a/c',
        'X-Custom': 'drop-me',
      },
    });
    const out = buildProxiedHeaders(req, 'https://router.example.com', 'https://backend.example.com');
    expect(out.get('Authorization')).toBe('Basic eA==');
    expect(out.get('Destination')).toBe('https://backend.example.com/a/c');
    expect(out.get('X-Custom')).toBeNull();
  });

  it('forwards User-Agent/Translate/Brief, strips X-Backend and drops Access credentials unless asked', () => {
    const req = new Request('https://router.example.com/a/b', {
      method: 'PROPFIND',
      headers: {
        Authorization: 'Basic eA==',
        Cookie: 'CF_Authorization=abc',
        'User-Agent': 'Cyberduck/9.0',
        Translate: 'f',
        Brief: 'T',
        'X-Backend': 'office',
      },
    });
    const out = buildProxiedHeaders(req, 'https://router.example.com', 'https://backend.example.com');
    expect(out.get('Cookie')).toBeNull();
    const browser = buildProxiedHeaders(req, 'https://router.example.com', 'https://backend.example.com', { accessCredentials: true });
    expect(browser.get('Cookie')).toBe('CF_Authorization=abc');
    expect(out.get('User-Agent')).toBe('Cyberduck/9.0');
    expect(out.get('Translate')).toBe('f');
    expect(out.get('Brief')).toBe('T');
    expect(out.get('X-Backend')).toBeNull();
  });

  it('filters response headers to the allowlist', () => {
    const incoming = new Headers({ ETag: '"1"', 'X-Internal': 'no', 'Content-Type': 'text/plain' });
    const out = filterProxiedResponseHeaders(incoming);
    expect(out.get('ETag')).toBe('"1"');
    expect(out.get('X-Internal')).toBeNull();
  });

  it('forwards MS-Author-Via for Windows clients', () => {
    const incoming = new Headers({ 'MS-Author-Via': 'DAV', DAV: '1, 2', Allow: 'OPTIONS, GET' });
    const out = filterProxiedResponseHeaders(incoming);
    expect(out.get('MS-Author-Via')).toBe('DAV');
    expect(out.get('DAV')).toBe('1, 2');
  });

  it('reads proxy timeout with default fallback', () => {
    expect(getProxyTimeoutMs({ BACKEND_FETCH_TIMEOUT_MS: '1234' })).toBe(1234);
    expect(getProxyTimeoutMs({})).toBe(8000);
  });
});

describe('AppConfiguration router limits', () => {
  it('applies defaults and env overrides', () => {
    expect(AppConfiguration.fromEnv({}).getMaxBackendsPerUser()).toBe(20);
    expect(AppConfiguration.fromEnv({ MAX_BACKENDS_PER_USER: '3' }).getMaxBackendsPerUser()).toBe(3);
    expect(AppConfiguration.fromEnv({}).getBackendFetchTimeoutMs()).toBe(8000);
  });

  it('reports malformed numeric vars', () => {
    expect(AppConfiguration.fromEnv({ MAX_BACKENDS_PER_USER: 'banana' }).validate()).toEqual([
      'Invalid configuration: MAX_BACKENDS_PER_USER must be a positive integer',
    ]);
    expect(AppConfiguration.fromEnv({}).validate()).toEqual([]);
  });
});

describe('request scope composition', () => {
  it('resolves backend service and memoizes DAO thunks', async () => {
    const scope = createRequestScope({ DB: fakeDb() });
    expect(scope.get(Tokens.BackendService)).toBe(scope.get(Tokens.BackendService));
    const thunk = scope.get(Tokens.RouterBackendDAO);
    const dao = await thunk();
    expect(dao).toBe(await thunk());
    vi.useFakeTimers();
    vi.useRealTimers();
  });
});
