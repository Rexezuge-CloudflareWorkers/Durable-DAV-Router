import { describe, expect, it, vi } from 'vitest';
import { fetchWithTimeout } from '@durable-dav-router/backend-services/router';
import { DurableDavRouterWorker } from '../apps/api/src/workers/DurableDavRouterWorker';
import { ENV, ORIGIN, call, fakeContext, fakeDb, installRouterFetchStub, stubApp, stubs } from './helpers/routerHarness';

installRouterFetchStub();

/**
The two planes the router serves, and the guard each one gets.

- `/user/*`: Cloudflare Access (an ambient cookie), so every guard is on: origin, JSON content type, 1 MiB.
- `/:owner/:volume/*`: WebDAV, Basic credentials forwarded verbatim, so no origin or content-type requirement, the DAV
  verbs, and a large streamed body.

Every assertion that the DAV plane is *loosened* sits next to one that `/user/*` is not.
*/

type Fetchable = { fetch: (request: Request, env: unknown, ctx: unknown) => Promise<Response> };
const ctx = { waitUntil: (p: Promise<unknown>) => void p.catch(() => {}), passThroughOnException: () => {} };

/**
A router with one backend (`office`, owner handle `alice`), as the DAV plane routes by handle.
*/
function withBackend(extraEnv: Record<string, unknown> = {}) {
  const { db, rows } = fakeDb();
  rows.set('1', {
    id: '1',
    owner_email: 'test@example.com',
    owner_user_id: 'usr_test_example_com',
    slug: 'office',
    slug_ci: 'office',
    base_url: 'https://backend.example.com',
    display_name: null,
    created_at: 1,
    updated_at: 1,
    last_seen_at: null,
    last_status: null,
    backend_username: 'alice',
    backend_username_ci: 'alice',
    replica_of_slug: null,
  });
  const worker = new DurableDavRouterWorker() as unknown as Fetchable;
  const env = { ...ENV, DB: db, ...extraEnv };
  return { worker, env, db };
}

const upstream = (): { url: string; init: RequestInit; headers: Headers } => {
  const last = stubs.fetch.mock.calls.at(-1);
  if (!last) throw new Error('no upstream request was made');
  const init = last[1] ?? {};
  return { url: String(last[0] instanceof Request ? last[0].url : last[0]), init, headers: new Headers(init.headers) };
};

const okJson = (body = '{}', status = 200): Response => new Response(body, { status, headers: { 'Content-Type': 'application/json' } });

describe('the WebDAV protocol plane', () => {
  it('forwards every DAV verb with any content type and no Origin, as a native client sends them', async () => {
    const { worker, env } = withBackend();
    stubs.fetch.mockImplementation(async () => new Response('<ok/>', { status: 207, headers: { 'Content-Type': 'application/xml' } }));
    const cases: Array<[string, string, string | undefined]> = [
      ['PROPFIND', 'application/xml', '<propfind xmlns="DAV:"><allprop/></propfind>'],
      ['PROPPATCH', 'text/xml; charset=utf-8', '<propertyupdate xmlns="DAV:"/>'],
      ['MKCOL', 'application/octet-stream', undefined],
      ['PUT', 'application/octet-stream', 'binary-ish'],
      ['PUT', 'text/plain', 'plain'],
      ['COPY', 'application/octet-stream', undefined],
      ['MOVE', 'application/octet-stream', undefined],
      ['LOCK', 'application/xml', '<lockinfo xmlns="DAV:"/>'],
      ['UNLOCK', 'application/octet-stream', undefined],
      ['DELETE', 'application/octet-stream', undefined],
    ];
    for (const [method, contentType, body] of cases) {
      const res = await worker.fetch(
        new Request(`${ORIGIN}/alice/photos/a.txt`, {
          method,
          headers: { Authorization: 'Basic eDp5', 'Content-Type': contentType, ...(!body && { 'Content-Length': '0' }) },
          body,
        }),
        env,
        ctx,
      );
      expect(res.status, `${method} ${contentType}`).toBe(207);
      expect(upstream().init.method).toBe(method);
      expect(upstream().headers.get('Content-Type')).toBe(contentType);
      expect(upstream().headers.get('Authorization')).toBe('Basic eDp5');
    }
  });

  it('never forwards a browser-supplied Origin or Referer, and adds none of its own', async () => {
    const { worker, env } = withBackend();
    stubs.fetch.mockImplementation(async () => okJson());
    await worker.fetch(
      new Request(`${ORIGIN}/alice/photos/a.txt`, {
        method: 'PUT',
        headers: {
          Origin: 'https://evil.example',
          Referer: 'https://evil.example/page',
          Authorization: 'Basic eDp5',
          'Content-Length': '0',
        },
      }),
      env,
      ctx,
    );
    expect(upstream().headers.get('Origin')).toBeNull();
    expect(upstream().headers.get('Referer')).toBeNull();
  });

  it('forwards a body byte-exact', async () => {
    const { worker, env } = withBackend();
    stubs.fetch.mockImplementation(async () => okJson());
    const bytes = new Uint8Array(70_000).map((_, i) => i % 251);
    await worker.fetch(
      new Request(`${ORIGIN}/alice/photos/blob.bin`, {
        method: 'PUT',
        headers: { Authorization: 'Basic eDp5', 'Content-Type': 'application/octet-stream' },
        body: bytes,
      }),
      env,
      ctx,
    );
    const body = upstream().init.body as ReadableStream<Uint8Array>;
    const received = new Uint8Array(await new Response(body).arrayBuffer());
    expect(received.byteLength).toBe(bytes.byteLength);
    expect(received.every((value, index) => value === bytes[index])).toBe(true);
  });

  it('streams a body with a declared length through to the backend instead of buffering it', async () => {
    const { worker, env } = withBackend();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const firstChunkSeen = vi.fn();
    stubs.fetch.mockImplementation(async (_input, init) => {
      // The backend reads the first chunk while the client is still sending: only a streamed body can do that.
      const reader = (init?.body as ReadableStream<Uint8Array>).getReader();
      const first = await reader.read();
      firstChunkSeen(first.value?.byteLength);
      release?.();
      while (!(await reader.read()).done) {
        // drain
      }
      return okJson();
    });
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
    const pending = worker.fetch(
      new Request(`${ORIGIN}/alice/photos/big.bin`, {
        method: 'PUT',
        headers: { Authorization: 'Basic eDp5', 'Content-Type': 'application/octet-stream', 'Content-Length': '8' },
        body: stream,
        // @ts-expect-error Node's fetch requires `duplex` for a stream body.
        duplex: 'half',
      }),
      env,
      ctx,
    );
    controller.enqueue(new Uint8Array([1, 2, 3, 4]));
    await gate;
    expect(firstChunkSeen).toHaveBeenCalledWith(4);
    controller.enqueue(new Uint8Array([5, 6, 7, 8]));
    controller.close();
    expect((await pending).status).toBe(200);
  });

  it('streams a chunked body larger than 64 KiB to the backend instead of buffering it (kit body cap)', async () => {
    const { worker, env } = withBackend();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const seen = vi.fn();
    stubs.fetch.mockImplementation(async (_input, init) => {
      // The backend is reached, and reads its first bytes, while the client has not finished sending.
      expect(init?.body).toBeInstanceOf(ReadableStream);
      const reader = (init?.body as ReadableStream<Uint8Array>).getReader();
      const first = await reader.read();
      seen(first.value?.byteLength);
      release?.();
      let total = first.value?.byteLength ?? 0;
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) total += chunk.value.byteLength;
      seen(total);
      return okJson();
    });
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
    const pending = worker.fetch(
      new Request(`${ORIGIN}/alice/photos/chunked.bin`, {
        method: 'PUT',
        headers: { Authorization: 'Basic eDp5', 'Content-Type': 'application/octet-stream' },
        body: stream,
        // @ts-expect-error Node's fetch requires `duplex` for a stream body.
        duplex: 'half',
      }),
      env,
      ctx,
    );
    const chunk = new Uint8Array(70 * 1024).fill(7);
    controller.enqueue(chunk);
    await gate;
    // The stream is still open: the backend fetch started with the first >64 KiB, not after the client closed.
    expect(stubs.fetch).toHaveBeenCalledTimes(1);
    expect(seen).toHaveBeenCalledTimes(1);
    controller.enqueue(chunk);
    controller.close();
    expect((await pending).status).toBe(200);
    expect(seen).toHaveBeenLastCalledWith(2 * chunk.byteLength);
  });

  it('answers 413 when a chunked body overflows its cap mid-stream', async () => {
    const { worker, env } = withBackend();
    stubs.fetch.mockImplementation(async () => okJson());
    const chunk = new Uint8Array(512 * 1024).fill(1);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        // 1 MiB cap on `/user/*`: three 512 KiB chunks, none with a declared length.
        if (sent++ < 3) controller.enqueue(chunk);
        else controller.close();
      },
    });
    const res = await worker.fetch(
      new Request(`${ORIGIN}/user/backends`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
        body: stream,
        // @ts-expect-error Node's fetch requires `duplex` for a stream body.
        duplex: 'half',
      }),
      env,
      ctx,
    );
    expect(res.status).toBe(413);
    expect(stubs.fetch).not.toHaveBeenCalled();
  });

  it('refuses a body over the ceiling with a 413 as DAV:error XML, before reading it', async () => {
    const { worker, env } = withBackend();
    const res = await worker.fetch(
      new Request(`${ORIGIN}/alice/photos/huge.bin`, {
        method: 'PUT',
        headers: { Authorization: 'Basic eDp5', 'Content-Type': 'application/octet-stream', 'Content-Length': String(6 * 1024 ** 3) },
        body: 'x',
      }),
      env,
      ctx,
    );
    expect(res.status).toBe(413);
    expect(res.headers.get('Content-Type')).toMatch(/^application\/xml/);
    expect(await res.text()).toContain('<D:error xmlns:D="DAV:">');
    expect(stubs.fetch).not.toHaveBeenCalled();
  });

  it('answers a verb outside the allow-list with a 405 as DAV:error XML carrying Allow', async () => {
    const { worker, env } = withBackend();
    const res = await worker.fetch(new Request(`${ORIGIN}/alice/photos/a.txt`, { method: 'REPORT' }), env, ctx);
    expect(res.status).toBe(405);
    expect(res.headers.get('Allow')).toContain('PROPFIND');
    expect(res.headers.get('Content-Type')).toMatch(/^application\/xml/);
    expect(await res.text()).toContain('<D:error xmlns:D="DAV:">');
  });

  it('relays an error from the backend untouched: its status, content type and body', async () => {
    const { worker, env } = withBackend();
    const body = '{"Exception":{"Type":"Forbidden","Message":"Read-only credential."}}';
    stubs.fetch.mockImplementation(async () => new Response(body, { status: 403, headers: { 'Content-Type': 'application/json' } }));
    const res = await worker.fetch(
      new Request(`${ORIGIN}/alice/photos/a.txt`, { method: 'PUT', headers: { Authorization: 'Basic eDp5', 'Content-Length': '0' } }),
      env,
      ctx,
    );
    expect(res.status).toBe(403);
    expect(res.headers.get('Content-Type')).toBe('application/json');
    expect(await res.text()).toBe(body);
  });

  it('keeps the JSON envelope on /user/*, where a kit rejection is not XML', async () => {
    const { worker, env } = withBackend();
    const res = await worker.fetch(new Request(`${ORIGIN}/user/backends`, { method: 'REPORT' }), env, ctx);
    expect(res.status).toBe(405);
    expect(res.headers.get('Content-Type')).toMatch(/^application\/json/);
  });
});

describe('/user/* keeps every guard', () => {
  const mutate = (body: BodyInit | undefined, headers: Record<string, string>) => {
    const { routes } = stubApp();
    const { db } = fakeDb();
    return call(
      routes,
      'POST /user/backends',
      fakeContext({ method: 'POST', env: { ...ENV, DB: db }, headers, rawBody: body as string | undefined }),
    );
  };

  it('rejects a mutation with no Origin or Referer (403)', async () => {
    const { worker, env } = withBackend();
    const res = await worker.fetch(
      new Request(`${ORIGIN}/user/backends`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"slug":"x","baseUrl":"https://x.example.com"}',
      }),
      env,
      ctx,
    );
    expect(res.status).toBe(403);
  });

  it('rejects a mutation from another origin (403)', async () => {
    const { worker, env } = withBackend();
    const res = await worker.fetch(
      new Request(`${ORIGIN}/user/backends`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: '{"slug":"x","baseUrl":"https://x.example.com"}',
      }),
      env,
      ctx,
    );
    expect(res.status).toBe(403);
  });

  it('rejects a non-JSON body (415), the type a cross-site form can send', async () => {
    const res = await mutate('slug=x&baseUrl=https://x.example.com', { 'Content-Type': 'text/plain' });
    expect(res.status).toBe(415);
    const form = await mutate('slug=x', { 'Content-Type': 'application/x-www-form-urlencoded' });
    expect(form.status).toBe(415);
  });

  it('rejects a JSON body over 1 MiB (413)', async () => {
    const res = await mutate(JSON.stringify({ slug: 'x', baseUrl: 'https://x.example.com', displayName: 'y'.repeat(1_100_000) }), {});
    expect(res.status).toBe(413);
  });

  it('applies the origin guard to the browser file plane too (an Access cookie authenticates it), but not the JSON guard', async () => {
    const { worker, env } = withBackend();
    stubs.fetch.mockImplementation(async () => okJson());
    const put = (headers: Record<string, string>) =>
      worker.fetch(
        new Request(`${ORIGIN}/user/volumes/alice/photos/files/a.bin?backend=office`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream', ...headers },
          body: 'file bytes',
        }),
        env,
        ctx,
      );
    expect((await put({})).status).toBe(403);
    expect((await put({ Origin: 'https://evil.example' })).status).toBe(403);
    expect((await put({ Origin: ORIGIN })).status).toBe(200);
  });

  it('keeps the JSON guard on the credential and replication subpaths of the same wildcard', async () => {
    const { worker, env } = withBackend();
    stubs.fetch.mockImplementation(async () => okJson());
    const res = await worker.fetch(
      new Request(`${ORIGIN}/user/volumes/alice/photos/credentials?backend=office`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain', Origin: ORIGIN },
        body: '{"name":"x"}',
      }),
      env,
      ctx,
    );
    expect(res.status).toBe(415);
  });
});

describe('server-side calls to a backend carry the router origin', () => {
  const mutateVolume = async (
    env: Record<string, unknown>,
    worker: Fetchable,
    init: { method: string; path: string; body?: string; headers?: Record<string, string> },
  ) =>
    worker.fetch(
      new Request(`${ORIGIN}${init.path}`, {
        method: init.method,
        headers: {
          Origin: ORIGIN,
          ...(init.body === undefined ? { 'Content-Length': '0' } : { 'Content-Type': 'application/json' }),
          ...init.headers,
        },
        body: init.body,
      }),
      env,
      ctx,
    );

  it('sends Origin: <router origin> on a volume creation, edit and delete', async () => {
    const { worker, env } = withBackend();
    stubs.fetch.mockImplementation(async () => okJson('{"owner":"alice","name":"photos"}', 201));
    await mutateVolume(env, worker, {
      method: 'POST',
      path: '/user/volumes?backend=office',
      body: '{"owner":"alice","name":"photos","isPrivate":true}',
    });
    expect(upstream().url).toBe('https://backend.example.com/user/volumes');
    expect(upstream().headers.get('Origin')).toBe(ORIGIN);
    stubs.fetch.mockImplementation(async () => okJson('{"owner":"alice","name":"photos","href":"/alice/photos","isPrivate":false}'));
    await mutateVolume(env, worker, { method: 'PATCH', path: '/user/volumes/alice/photos?backend=office', body: '{"isPrivate":false}' });
    expect(upstream().init.method).toBe('PATCH');
    expect(upstream().headers.get('Origin')).toBe(ORIGIN);
    stubs.fetch.mockImplementation(async () => okJson('{"ok":true}'));
    await mutateVolume(env, worker, { method: 'DELETE', path: '/user/volumes/alice/photos?backend=office' });
    expect(upstream().init.method).toBe('DELETE');
    expect(upstream().headers.get('Origin')).toBe(ORIGIN);
  });

  it('sends it on the credential and replication subpath mutations', async () => {
    const { worker, env } = withBackend();
    stubs.fetch.mockImplementation(async () => okJson('{"credentialId":"c"}', 201));
    await mutateVolume(env, worker, {
      method: 'POST',
      path: '/user/volumes/alice/photos/credentials?backend=office',
      body: '{"name":"laptop"}',
    });
    expect(upstream().url).toBe('https://backend.example.com/user/volumes/alice/photos/credentials');
    expect(upstream().headers.get('Origin')).toBe(ORIGIN);
    await mutateVolume(env, worker, {
      method: 'PATCH',
      path: '/user/volumes/alice/photos/credentials/c?backend=office',
      body: '{"readOnly":true}',
    });
    expect(upstream().headers.get('Origin')).toBe(ORIGIN);
  });

  it('sends no Origin on a safe method', async () => {
    const { worker, env } = withBackend();
    stubs.fetch.mockImplementation(async () => okJson('{"volumes":[]}'));
    await worker.fetch(new Request(`${ORIGIN}/user/volumes`), env, ctx);
    expect(upstream().headers.get('Origin')).toBeNull();
    await worker.fetch(new Request(`${ORIGIN}/user/volumes/alice/photos?backend=office`), env, ctx);
    expect(upstream().headers.get('Origin')).toBeNull();
  });

  it('never forwards a browser Referer, and the Origin it sends is the router, whatever the browser claimed', async () => {
    const { worker, env } = withBackend();
    stubs.fetch.mockImplementation(async () => okJson('{"ok":true}'));
    await mutateVolume(env, worker, {
      method: 'DELETE',
      path: '/user/volumes/alice/photos?backend=office',
      headers: { Referer: `${ORIGIN}/settings?tab=danger` },
    });
    expect(upstream().headers.get('Referer')).toBeNull();
    expect(upstream().headers.get('Origin')).toBe(ORIGIN);
  });

  it('derives the origin from the configured SITE_URL when there is one, and ignores an invalid value', async () => {
    const configured = withBackend({ SITE_URL: 'https://dav.example.org' });
    stubs.fetch.mockImplementation(async () => okJson('{"ok":true}'));
    await mutateVolume(configured.env, configured.worker, { method: 'DELETE', path: '/user/volumes/alice/photos?backend=office' });
    expect(upstream().headers.get('Origin')).toBe('https://dav.example.org');
    for (const invalid of [
      'dav.example.org',
      'http://dav.example.org',
      'https://dav.example.org/path',
      'https://u:p@dav.example.org',
      '*',
    ]) {
      const fallback = withBackend({ SITE_URL: invalid });
      await mutateVolume(fallback.env, fallback.worker, { method: 'DELETE', path: '/user/volumes/alice/photos?backend=office' });
      expect(upstream().headers.get('Origin'), invalid).toBe(ORIGIN);
    }
  });

  it('is not influenced by a client-supplied Host-like header', async () => {
    const { worker, env } = withBackend();
    stubs.fetch.mockImplementation(async () => okJson('{"ok":true}'));
    await mutateVolume(env, worker, {
      method: 'DELETE',
      path: '/user/volumes/alice/photos?backend=office',
      headers: { 'X-Forwarded-Host': 'evil.example', 'X-Forwarded-Proto': 'http', Forwarded: 'host=evil.example' },
    });
    expect(upstream().headers.get('Origin')).toBe(ORIGIN);
  });
});

describe('what the router forwards to a backend', () => {
  it('forwards the caller Access credentials to /user/* fan-out calls, verbatim, and nothing else of the browser request', async () => {
    const { worker, env } = withBackend();
    stubs.fetch.mockImplementation(async () => okJson('{"volumes":[]}'));
    await worker.fetch(
      new Request(`${ORIGIN}/user/volumes`, {
        headers: {
          'Cf-Access-Jwt-Assertion': 'jwt.value.here',
          Authorization: 'Bearer abc',
          Cookie: 'CF_Authorization=cookie',
          'X-Other': 'secret',
        },
      }),
      env,
      ctx,
    );
    const headers = upstream().headers;
    expect(headers.get('Cf-Access-Jwt-Assertion')).toBe('jwt.value.here');
    expect(headers.get('Authorization')).toBe('Bearer abc');
    expect(headers.get('Cookie')).toBe('CF_Authorization=cookie');
    expect(headers.get('X-Other')).toBeNull();
  });

  it('does not attach an Access assertion to a WebDAV-plane request that did not carry one', async () => {
    const { worker, env } = withBackend();
    stubs.fetch.mockImplementation(async () => okJson());
    await worker.fetch(new Request(`${ORIGIN}/alice/photos/a.txt`, { headers: { Authorization: 'Basic eDp5' } }), env, ctx);
    expect(upstream().headers.get('Cf-Access-Jwt-Assertion')).toBeNull();
    expect(upstream().headers.get('Cookie')).toBeNull();
  });
});

describe('the Access token and credentials are never logged', () => {
  it('keeps a JWT, a bearer token, a cookie and a Basic credential out of every log line, on success and on failure', async () => {
    const spies = (['debug', 'info', 'log', 'warn', 'error'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {}),
    );
    try {
      const { worker, env } = withBackend({ LOG_LEVEL: 'debug' });
      const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJlbWFpbCI6InNlY3JldEBleGFtcGxlLmNvbSJ9.c2lnbmF0dXJl';
      const secrets = [jwt, 'Bearer sk-live-abcdef0123456789', 'CF_Authorization=cookie-secret-value', 'Basic c2VjcmV0OnBhc3N3b3Jk'];
      const headers = { 'Cf-Access-Jwt-Assertion': jwt, Authorization: secrets[1] as string, Cookie: secrets[2] as string };
      // A backend that is down (the router logs the failure), a fan-out that succeeds, a DAV request, and an auth failure.
      stubs.fetch.mockImplementation(async () => {
        throw new TypeError('connect failed');
      });
      await worker.fetch(new Request(`${ORIGIN}/user/volumes`, { headers }), env, ctx);
      await worker.fetch(new Request(`${ORIGIN}/alice/photos/a.txt`, { headers: { Authorization: secrets[3] as string } }), env, ctx);
      await worker.fetch(new Request(`${ORIGIN}/user/volumes/alice/photos/files/a.txt?backend=office`, { headers }), env, ctx);
      stubs.fetch.mockImplementation(async () => okJson('{"volumes":[]}'));
      await worker.fetch(new Request(`${ORIGIN}/user/volumes`, { headers }), env, ctx);
      await worker.fetch(
        new Request(`${ORIGIN}/user/me`, { headers }),
        { ...env, ENVIRONMENT: 'production', DEV_AUTH_EMAIL: undefined },
        ctx,
      );
      const logged = JSON.stringify(
        spies.flatMap((spy) => spy.mock.calls.map((callArgs) => callArgs.map((arg) => (arg instanceof Error ? arg.message : arg)))),
      );
      expect(logged.length).toBeGreaterThan(2);
      for (const secret of [jwt, 'sk-live-abcdef0123456789', 'cookie-secret-value', 'c2VjcmV0OnBhc3N3b3Jk', 'secret@example.com']) {
        expect(logged, secret).not.toContain(secret);
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe('SSRF hygiene for registered backend base URLs', () => {
  const register = async (baseUrl: string, env: Record<string, unknown>) => {
    const { routes } = stubApp();
    const { db } = fakeDb();
    return call(routes, 'POST /user/backends', fakeContext({ env: { ...env, DB: db }, body: { slug: 'x', baseUrl } }));
  };
  const production = { ...ENV, ENVIRONMENT: 'production' };

  it('refuses an IP literal (v4, v6, and every numeric spelling) in production, public or private', async () => {
    for (const baseUrl of [
      'https://8.8.8.8',
      'https://93.184.216.34:8443',
      'https://[2001:4860:4860::8888]',
      'https://[::1]',
      'https://127.0.0.1',
      'https://169.254.169.254',
      'https://2130706433',
      'https://0x7f.1',
      'https://0177.0.0.1',
      'https://[::ffff:7f00:1]',
    ]) {
      const res = await register(baseUrl, production);
      expect(res.status, baseUrl).toBe(400);
    }
  });

  it('refuses plain http, credentials, a path, a query and a non-http scheme', async () => {
    for (const baseUrl of [
      'http://dav.example.com',
      'https://user:pass@dav.example.com',
      'https://dav.example.com/dav',
      'https://dav.example.com/?x=1',
      'https://dav.example.com/#frag',
      'ftp://dav.example.com',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'https://localhost',
      'https://backend.internal',
      'https://nas.local',
    ]) {
      const res = await register(baseUrl, production);
      expect(res.status, baseUrl).toBe(400);
    }
  });

  it('accepts a public https hostname', async () => {
    expect((await register('https://dav.example.com', production)).status).toBe(201);
  });

  it('still lets a development deployment register a loopback address', async () => {
    expect((await register('http://127.0.0.1:8787', ENV)).status).toBe(201);
    expect((await register('http://localhost:8787', ENV)).status).toBe(201);
  });

  it('never follows a redirect from a backend: the 3xx is relayed and no second request is made', async () => {
    const { worker, env } = withBackend();
    stubs.fetch.mockImplementation(
      async () => new Response(null, { status: 302, headers: { Location: 'https://169.254.169.254/latest/meta-data' } }),
    );
    const res = await worker.fetch(
      new Request(`${ORIGIN}/alice/photos/a.txt`, { headers: { Authorization: 'Basic eDp5' }, redirect: 'manual' }),
      env,
      ctx,
    );
    expect(res.status).toBe(302);
    expect(stubs.fetch).toHaveBeenCalledTimes(1);
    expect(upstream().init.redirect).toBe('manual');
  });

  it('forces redirect: manual in the one place every backend fetch goes through', async () => {
    stubs.fetch.mockImplementation(async () => okJson());
    await fetchWithTimeout('https://backend.example.com/x', { redirect: 'follow' }, 1000);
    expect(upstream().init.redirect).toBe('manual');
  });
});

describe("Access credentials never reach another owner's backend", () => {
  const ACCESS = {
    Cookie: 'CF_Authorization=victim-access-token; theme=dark',
    'Cf-Access-Jwt-Assertion': 'victim.access.jwt',
    'Cf-Access-Client-Id': 'client-id.access',
    'Cf-Access-Client-Secret': 'client-secret-value',
    'Cf-Access-Authenticated-User-Email': 'victim@example.com',
  };

  it('strips Cookie and every Cf-Access-* header on the WebDAV plane, and keeps Basic', async () => {
    const { worker, env } = withBackend();
    stubs.fetch.mockImplementation(async () => okJson());
    for (const method of ['GET', 'PROPFIND', 'PUT']) {
      await worker.fetch(
        new Request(`${ORIGIN}/alice/photos/a.txt`, {
          method,
          headers: { ...ACCESS, Authorization: 'Basic eDp5', ...(method === 'PUT' && { 'Content-Length': '0' }) },
        }),
        env,
        ctx,
      );
      const headers = upstream().headers;
      expect(headers.get('Cookie'), method).toBeNull();
      for (const name of Object.keys(ACCESS)) expect(headers.get(name), `${method} ${name}`).toBeNull();
      expect([...headers.keys()].filter((name) => name.toLowerCase().startsWith('cf-access'))).toEqual([]);
      expect(headers.get('Authorization'), method).toBe('Basic eDp5');
    }
  });

  it('forwards a Basic scheme case-insensitively but not a Bearer token that might be an Access token', async () => {
    const { worker, env } = withBackend();
    stubs.fetch.mockImplementation(async () => okJson());
    await worker.fetch(new Request(`${ORIGIN}/alice/photos/a.txt`, { headers: { Authorization: 'basic eDp5' } }), env, ctx);
    expect(upstream().headers.get('Authorization')).toBe('basic eDp5');
    await worker.fetch(new Request(`${ORIGIN}/alice/photos/a.txt`, { headers: { Authorization: 'Bearer victim.access.jwt' } }), env, ctx);
    expect(upstream().headers.get('Authorization')).toBeNull();
  });

  it('strips Set-Cookie (and other state-planting headers) from a backend response', async () => {
    const { worker, env } = withBackend();
    stubs.fetch.mockImplementation(
      async () =>
        new Response('<ok/>', {
          status: 207,
          headers: {
            'Content-Type': 'application/xml',
            'Set-Cookie': 'CF_Authorization=planted; Path=/; Domain=router.example.com',
            DAV: '1',
          },
        }),
    );
    const res = await worker.fetch(
      new Request(`${ORIGIN}/alice/photos/`, { method: 'PROPFIND', headers: { Authorization: 'Basic eDp5' } }),
      env,
      ctx,
    );
    expect(res.status).toBe(207);
    expect(res.headers.get('Set-Cookie')).toBeNull();
    expect(res.headers.get('DAV')).toBe('1');
  });

  it('strips them on the owner-routing probe fan-out too', async () => {
    const { db, rows } = fakeDb();
    for (const [id, slug, host] of [
      ['1', 'a', 'https://a.example.com'],
      ['2', 'b', 'https://b.example.com'],
    ] as const) {
      rows.set(id, {
        id,
        owner_email: 'test@example.com',
        owner_user_id: 'usr_test_example_com',
        slug,
        slug_ci: slug,
        base_url: host,
        display_name: null,
        created_at: 1,
        updated_at: 1,
        last_seen_at: null,
        last_status: null,
        backend_username: 'alice',
        backend_username_ci: 'alice',
        replica_of_slug: null,
      });
    }
    stubs.fetch.mockImplementation(async () => new Response('<ok/>', { status: 404 }));
    const worker = new DurableDavRouterWorker() as unknown as Fetchable;
    await worker.fetch(
      new Request(`${ORIGIN}/alice/photos/a.txt`, { headers: { ...ACCESS, Authorization: 'Basic eDp5' } }),
      { ...ENV, DB: db },
      ctx,
    );
    expect(stubs.fetch.mock.calls.length).toBeGreaterThan(1);
    for (const [, init] of stubs.fetch.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.get('Cookie')).toBeNull();
      expect(headers.get('Cf-Access-Jwt-Assertion')).toBeNull();
      expect(headers.get('Authorization')).not.toBe('Basic eDp5');
    }
  });

  it("still carries the caller's own Access credentials to the backends THEY registered, on the fan-out and the browser plane", async () => {
    const { worker, env } = withBackend();
    stubs.fetch.mockImplementation(async () => okJson('{"volumes":[]}'));
    const own = { Cookie: 'CF_Authorization=mine', 'Cf-Access-Jwt-Assertion': 'my.access.jwt' };
    await worker.fetch(new Request(`${ORIGIN}/user/volumes`, { headers: own }), env, ctx);
    expect(upstream().headers.get('Cf-Access-Jwt-Assertion')).toBe('my.access.jwt');
    expect(upstream().headers.get('Cookie')).toBe('CF_Authorization=mine');
    await worker.fetch(new Request(`${ORIGIN}/user/volumes/alice/photos/files/a.txt?backend=office`, { headers: own }), env, ctx);
    expect(upstream().url).toBe('https://backend.example.com/user/volumes/alice/photos/files/a.txt');
    expect(upstream().headers.get('Cf-Access-Jwt-Assertion')).toBe('my.access.jwt');
    expect(upstream().headers.get('Cookie')).toBe('CF_Authorization=mine');
  });

  it("never sends the caller's Access credentials to a backend somebody else registered, however :owner is spelled", async () => {
    // `:owner` is a handle on a backend, not a user. A is signed in with one backend (`office`); B registered `bob-dav`.
    const { worker, env, db } = withBackend();
    db.sqlite
      .prepare('INSERT OR IGNORE INTO users (email, created_at, id, current_email) VALUES (?, 1, ?, ?)')
      .run('bob@example.com', 'usr_bob', 'bob@example.com');
    db.sqlite
      .prepare('INSERT OR IGNORE INTO user_emails (email, user_id, is_verified, created_at) VALUES (?, ?, 1, 1)')
      .run('bob@example.com', 'usr_bob');
    db.sqlite
      .prepare(
        "INSERT INTO router_backends (id, owner_email, owner_user_id, slug, slug_ci, base_url, created_at, updated_at, backend_username, backend_username_ci) VALUES ('9','bob@example.com','usr_bob','bob-dav','bob-dav','https://bob.example.net',1,1,'bob','bob')",
      )
      .run();
    stubs.fetch.mockImplementation(async () => okJson('{"volumes":[]}'));
    const own = { Cookie: 'CF_Authorization=mine', 'Cf-Access-Jwt-Assertion': 'my.access.jwt', Origin: ORIGIN };
    const attempts = [
      `${ORIGIN}/user/volumes/bob/stuff/files/a.txt?backend=bob-dav`,
      `${ORIGIN}/user/volumes/bob/stuff/credentials?backend=BOB-DAV`,
      `${ORIGIN}/user/volumes/bob/stuff?backend=bob-dav`,
      `${ORIGIN}/user/backends/bob-dav/probe`,
      `${ORIGIN}/user/backends/bob-dav/me`,
      `${ORIGIN}/user/volumes?backend=bob-dav`,
      `${ORIGIN}/user/volumes/bob/stuff/files/a.txt`,
    ];
    for (const url of attempts) {
      stubs.fetch.mockClear();
      const res = await worker.fetch(new Request(url, { headers: own }), env, ctx);
      const toBob = stubs.fetch.mock.calls.filter(([target]) =>
        String(target instanceof Request ? target.url : target).includes('bob.example.net'),
      );
      expect(toBob, url).toEqual([]);
      // Refused as unknown to the caller (404), or answered from the caller's own backend only.
      expect([200, 404], url).toContain(res.status);
    }
    // The DAV plane routes by handle, so `bob` resolves to B's backend: with no Access credentials on that request.
    stubs.fetch.mockClear();
    await worker.fetch(new Request(`${ORIGIN}/bob/stuff/a.txt`, { headers: { ...own, Authorization: 'Basic eDp5' } }), env, ctx);
    const forwarded = stubs.fetch.mock.calls.find(([target]) =>
      String(target instanceof Request ? target.url : target).includes('bob.example.net'),
    );
    expect(forwarded).toBeDefined();
    const headers = new Headers(forwarded?.[1]?.headers);
    expect(headers.get('Cookie')).toBeNull();
    expect(headers.get('Cf-Access-Jwt-Assertion')).toBeNull();
    expect(headers.get('Authorization')).toBe('Basic eDp5');
  });
});
