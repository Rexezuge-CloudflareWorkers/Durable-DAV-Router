import { afterEach, beforeEach, vi } from 'vitest';
import type { Mock } from 'vitest';
import type { RouterBackendRow } from '@durable-dav-router/backend-data/dao';
import { accessJwksFetch, forgeAccessJwt } from '@rexezuge/testing';
import { DurableDavRouterWorker } from '../../apps/api/src/workers/DurableDavRouterWorker';
import { createSqliteD1 } from './sqliteD1';
import type { SqliteD1 } from './sqliteD1';

type Row = RouterBackendRow;

/**
The `/user/*` suites drive the real worker (`createApiApp`: hardening, auth, contracts, error boundary) against a real
SQLite database with the repository's migrations applied. Nothing here interprets SQL: a wrong predicate fails the way it
would on D1, and a request that skips a guard (a missing `Origin`, a non-JSON body) is rejected the way it would be in
production.
*/
const ORIGIN = 'https://router.example.com';

/**
What a test says about one request. `params` fill `:name` segments of the route key; `url` overrides the path (a query).
*/
interface RequestSpec {
  method?: string;
  url?: string;
  env: Record<string, unknown>;
  body?: unknown;
  rawBody?: string;
  params?: Record<string, string>;
  headers?: Record<string, string>;
  email?: string;
}

function fakeContext(spec: Partial<RequestSpec> & { env: Record<string, unknown> }): RequestSpec {
  return spec;
}

/**
The account id for an address: derived, so two addresses are two accounts and ownership is decided by the id.
*/
function accountIdFor(email: string): string {
  return `usr_${email.replaceAll(/[^a-z0-9]+/gi, '_')}`;
}

/**
Register an account the way a first sign-in would have: the frozen anchor row in `users` and the verified address in
`user_emails`. A request authenticating as this address then resolves to this id instead of registering a new one.
*/
function ensureAccount(sqlite: SqliteD1['sqlite'], email: string, id = accountIdFor(email)): void {
  sqlite.prepare('INSERT OR IGNORE INTO users (email, created_at, id, current_email) VALUES (?, 1, ?, ?)').run(email, id, email);
  sqlite.prepare('INSERT OR IGNORE INTO user_emails (email, user_id, is_verified, created_at) VALUES (?, ?, 1, 1)').run(email, id);
}

/**
A `Map`-shaped view of `router_backends`, so a test can seed and inspect rows without writing SQL. Seeding registers the
owning account first (the foreign keys are real).
*/
class BackendRows {
  constructor(private readonly db: SqliteD1) {}

  public set(id: string, row: Row): this {
    ensureAccount(this.db.sqlite, row.owner_email, row.owner_user_id ?? accountIdFor(row.owner_email));
    this.db.sqlite
      .prepare(
        `INSERT OR REPLACE INTO router_backends (id, owner_email, owner_user_id, slug, slug_ci, base_url, display_name, created_at, updated_at,
           last_seen_at, last_status, backend_username, backend_username_ci, replica_of_slug)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        row.owner_email,
        row.owner_user_id ?? null,
        row.slug,
        row.slug_ci,
        row.base_url,
        row.display_name,
        row.created_at,
        row.updated_at,
        row.last_seen_at,
        row.last_status,
        row.backend_username,
        row.backend_username_ci,
        row.replica_of_slug ?? null,
      );
    return this;
  }

  public get(id: string): Row | undefined {
    return this.db.sqlite.prepare('SELECT * FROM router_backends WHERE id = ?').get(id) as Row | undefined;
  }

  public values(): Row[] {
    return this.db.sqlite.prepare('SELECT * FROM router_backends').all() as unknown as Row[];
  }

  public get size(): number {
    return this.values().length;
  }
}

function fakeDb(): { db: SqliteD1; rows: BackendRows } {
  const db = createSqliteD1();
  ensureAccount(db.sqlite, 'test@example.com');
  return { db, rows: new BackendRows(db) };
}

/**
The router under test: one worker instance (so its in-isolate rate-limit buckets are the test's own).
*/
type Router = { worker: { fetch: (request: Request, env: unknown, ctx: unknown) => Promise<Response> } };

function stubApp(): { app: null; routes: Router } {
  return { app: null, routes: { worker: new DurableDavRouterWorker() as unknown as Router['worker'] } };
}

const ENV = { ENVIRONMENT: 'development', DEV_AUTH_EMAIL: 'test@example.com' };

// The Access application the production-shaped requests are signed for.
const TEAM_DOMAIN = 'https://team.example.com';
const POLICY_AUD = 'router-test-aud';
const BYPASS_ENVIRONMENTS = new Set(['development', 'dev', 'local', 'test']);

// A holder object, not a reassigned module-level binding: `beforeEach` needs
// to install a fresh stub while individual tests re-implement it.
type FetchStub = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
const stubs: { fetch: Mock<FetchStub> } = { fetch: vi.fn<FetchStub>() };

/**
Install the fetch stub around every test of the importing suite (call once, at the top of the file). The kit verifies
Access tokens against the team's JWKS over `fetch`; the shared test key answers it, and every other request reaches
`stubs.fetch`, which is where the backend calls are asserted.
*/
function installRouterFetchStub(): void {
  beforeEach(() => {
    stubs.fetch = vi.fn<FetchStub>(async () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', accessJwksFetch(TEAM_DOMAIN, ((input, init) => stubs.fetch(input, init)) as typeof fetch));
  });
  afterEach(() => vi.restoreAllMocks());
}

const executionContext = () => ({
  waitUntil: (p: Promise<unknown>) => void p.catch(() => {}),
  passThroughOnException: () => {},
});

/**
One request through the whole worker, shaped the way the SPA sends it: same-origin `Origin` on a mutation, JSON content
type when there is a body, the signed-in address as the Access identity.
*/
const call = async (router: Router, key: string, spec: RequestSpec): Promise<Response> => {
  const [verb, routePath] = key.split(' ') as [string, string];
  const method = spec.method ?? verb;
  const filled = routePath.replaceAll(/:(\w+)/g, (_m, name: string) => encodeURIComponent(spec.params?.[name] ?? ''));
  const email = spec.email ?? 'test@example.com';
  const db = spec.env.DB as SqliteD1 | undefined;
  if (db?.sqlite) ensureAccount(db.sqlite, email);
  const url = spec.url ?? `${ORIGIN}${filled}`;
  const headers = new Headers(spec.headers);
  const hasBody = spec.rawBody !== undefined || spec.body !== undefined;
  if (hasBody && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  // A browser states `Content-Length: 0` for a body-less POST; without it the content-type guard treats the body as unknown.
  if (!hasBody && !['GET', 'HEAD', 'OPTIONS', 'DELETE'].includes(method) && !headers.has('Content-Length'))
    headers.set('Content-Length', '0');
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS' && !headers.has('Origin')) headers.set('Origin', new URL(url).origin);
  const request = new Request(url, {
    method,
    headers,
    body: spec.rawBody ?? (spec.body === undefined ? undefined : JSON.stringify(spec.body)),
  });
  // A development environment honours the `DEV_AUTH_EMAIL` bypass; anything else must present a signed Access token, which
  // is how a production-shaped request authenticates.
  const environment = (typeof spec.env.ENVIRONMENT === 'string' ? spec.env.ENVIRONMENT : 'production').toLowerCase();
  if (BYPASS_ENVIRONMENTS.has(environment)) {
    return router.worker.fetch(request, { ...spec.env, DEV_AUTH_EMAIL: email }, executionContext());
  }
  request.headers.set(
    'Cf-Access-Jwt-Assertion',
    await forgeAccessJwt({ email, aud: POLICY_AUD, teamDomain: TEAM_DOMAIN, emailVerified: true }),
  );
  return router.worker.fetch(request, { TEAM_DOMAIN, POLICY_AUD, ...spec.env }, executionContext());
};

export {
  BackendRows,
  ENV,
  ORIGIN,
  POLICY_AUD,
  TEAM_DOMAIN,
  accountIdFor,
  call,
  ensureAccount,
  fakeContext,
  fakeDb,
  installRouterFetchStub,
  stubApp,
  stubs,
};
export type { RequestSpec, Router };
