import { describe, expect, it } from 'vitest';
import { forgeAccessJwt } from '@rexezuge/testing';
import { isValidEmailFormat } from '@rexezuge/shared';
import { DurableDavRouterWorker } from '../apps/api/src/workers/DurableDavRouterWorker';
import { POLICY_AUD, TEAM_DOMAIN, ensureAccount, fakeDb, installRouterFetchStub } from './helpers/routerHarness';

installRouterFetchStub();

describe('isValidEmailFormat', () => {
  it('accepts ordinary addresses', () => {
    for (const email of ['a@b.co', 'user.name+tag@example.com', 'x_y@sub.domain.org']) {
      expect(isValidEmailFormat(email), email).toBe(true);
    }
  });

  it('rejects malformed addresses', () => {
    for (const email of ['', 'a', 'a@b', 'a b@c.com', '@b.com', 'a@', 'a@b c.com', 'a@@b.com']) {
      expect(isValidEmailFormat(email), JSON.stringify(email)).toBe(false);
    }
  });

  it('rejects an address beyond the length limit', () => {
    // 254 is the SMTP maximum; anything longer is a header-injection risk.
    const long = `${'a'.repeat(250)}@example.com`;
    expect(long.length).toBeGreaterThan(254);
    expect(isValidEmailFormat(long)).toBe(false);
  });
});

/**
`/user/*` authentication is the kit's `accessAuth`, wired in `userAuthentication`. These tests drive the whole worker with
real signed Access tokens (the shared test key answers the JWKS), so what is asserted is what a request experiences:
the resolution order, the bypass allow-list, and the single 401 for every verification failure.
*/
type Fetchable = { fetch: (request: Request, env: unknown, ctx: unknown) => Promise<Response> };
const ctx = { waitUntil: (p: Promise<unknown>) => void p.catch(() => {}), passThroughOnException: () => {} };

async function me(env: Record<string, unknown>, headers: Record<string, string> = {}): Promise<Response> {
  const { db } = fakeDb();
  const worker = new DurableDavRouterWorker() as unknown as Fetchable;
  return worker.fetch(new Request('https://router.example.com/user/me', { headers }), { DB: db, ...env }, ctx);
}

const PROD = { ENVIRONMENT: 'production', TEAM_DOMAIN: TEAM_DOMAIN, POLICY_AUD };

const token = (overrides: Partial<Parameters<typeof forgeAccessJwt>[0]> = {}): Promise<string> =>
  forgeAccessJwt({ email: 'alice@example.com', aud: POLICY_AUD, teamDomain: TEAM_DOMAIN, emailVerified: true, ...overrides });

describe('Access JWT', () => {
  it('authenticates a valid token and reports the account', async () => {
    const res = await me(PROD, { 'Cf-Access-Jwt-Assertion': await token() });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ email: 'alice@example.com', id: expect.stringMatching(/^usr_/) });
  });

  it('registers an unknown address on first sign-in and resolves the same account afterwards', async () => {
    const { db } = fakeDb();
    const worker = new DurableDavRouterWorker() as unknown as Fetchable;
    const request = async () =>
      worker.fetch(
        new Request('https://router.example.com/user/me', {
          headers: { 'Cf-Access-Jwt-Assertion': await token({ email: 'new@example.com' }) },
        }),
        { DB: db, ...PROD },
        ctx,
      );
    const first = (await (await request()).json()) as { id: string };
    const second = (await (await request()).json()) as { id: string };
    expect(second.id).toBe(first.id);
  });

  it('answers 401 for a missing, malformed, wrong-audience, wrong-team, expired or unverified token', async () => {
    const bad: Array<Record<string, string>> = [
      {},
      { 'Cf-Access-Jwt-Assertion': 'not.a.jwt' },
      { 'Cf-Access-Jwt-Assertion': await token({ aud: 'another-application' }) },
      { 'Cf-Access-Jwt-Assertion': await token({ teamDomain: 'https://other.example.com' }) },
      { 'Cf-Access-Jwt-Assertion': await token({ expiresInSeconds: -60 }) },
      { 'Cf-Access-Jwt-Assertion': await token({ emailVerified: false }) },
    ];
    for (const headers of bad) {
      const res = await me(PROD, headers);
      expect(res.status, JSON.stringify(headers)).toBe(401);
      expect(((await res.json()) as { Exception: { Type: string } }).Exception.Type).toBe('Unauthorized');
    }
  });

  it('fails closed when the verification configuration is missing', async () => {
    const res = await me({ ENVIRONMENT: 'production' }, { 'Cf-Access-Jwt-Assertion': await token() });
    expect(res.status).toBe(401);
  });
});

describe('DEV_AUTH_EMAIL and DEMO_MODE bypasses', () => {
  it('authenticate only in a development environment', async () => {
    for (const environment of ['development', 'dev', 'local', 'test']) {
      expect((await me({ ENVIRONMENT: environment, DEV_AUTH_EMAIL: 'dev@example.com' })).status, environment).toBe(200);
    }
  });

  it('are inert in production and for a value that merely looks non-production', async () => {
    for (const environment of ['production', 'staging', 'prod', 'Preview', 'prodcution', '']) {
      const env = { ENVIRONMENT: environment, DEV_AUTH_EMAIL: 'dev@example.com', DEMO_MODE: 'true' };
      expect((await me(env)).status, `[${environment}]`).toBe(401);
    }
  });

  it('are inert when ENVIRONMENT is unset', async () => {
    expect((await me({ DEV_AUTH_EMAIL: 'dev@example.com', DEMO_MODE: 'true' })).status).toBe(401);
  });

  it('prefer demo mode over the dev email, and the dev email over a JWT', async () => {
    const demo = await me({ ENVIRONMENT: 'development', DEMO_MODE: 'true', DEV_AUTH_EMAIL: 'dev@example.com' });
    expect(((await demo.json()) as { email: string }).email).toBe('demo@example.com');
    const dev = await me(
      { ...PROD, ENVIRONMENT: 'development', DEV_AUTH_EMAIL: 'dev@example.com' },
      { 'Cf-Access-Jwt-Assertion': await token() },
    );
    expect(((await dev.json()) as { email: string }).email).toBe('dev@example.com');
  });

  it('fail closed on a malformed bypass address rather than authenticating it', async () => {
    expect((await me({ ENVIRONMENT: 'development', DEV_AUTH_EMAIL: 'not-an-email' })).status).not.toBe(200);
  });

  it('ignore an empty or whitespace value', async () => {
    for (const value of ['', ' '.repeat(3)])
      expect((await me({ ENVIRONMENT: 'development', DEV_AUTH_EMAIL: value })).status, value).toBe(401);
  });
});

describe('account resolution', () => {
  it('maps a changed address to the same account, not a second empty one', async () => {
    const { db } = fakeDb();
    ensureAccount(db.sqlite, 'old@example.com', 'usr_moved');
    db.sqlite.prepare('UPDATE users SET current_email = ? WHERE id = ?').run('new@example.com', 'usr_moved');
    db.sqlite
      .prepare('INSERT INTO user_emails (email, user_id, is_verified, created_at) VALUES (?, ?, 1, 1)')
      .run('new@example.com', 'usr_moved');
    db.sqlite.prepare('UPDATE user_emails SET is_verified = 0 WHERE email = ?').run('old@example.com');
    const worker = new DurableDavRouterWorker() as unknown as Fetchable;
    const res = await worker.fetch(
      new Request('https://router.example.com/user/me', {
        headers: { 'Cf-Access-Jwt-Assertion': await token({ email: 'new@example.com' }) },
      }),
      { DB: db, ...PROD },
      ctx,
    );
    expect(await res.json()).toEqual({ email: 'new@example.com', id: 'usr_moved' });
  });
});
