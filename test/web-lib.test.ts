import { describe, expect, it, vi } from 'vitest';
import { ConflictError, NotFoundError, ServiceError } from '@rexezuge/errors';
import { getBackendErrorStatus, getBackendErrorType, readDav } from '../apps/web/src/lib/api';
import { BACKEND_TYPE_TO_FALLBACK, BACKEND_TYPE_TO_I18N_KEY, toLocalizedErrorMessage } from '../apps/web/src/lib/backendErrors';
import { formatBytes, formatExpiryTimestamp, resolveLocale } from '../apps/web/src/lib/format';
import { joinDavPath, parentDavPath, parseMultistatus } from '../apps/web/src/lib/davXml';
import { cn } from '@rexezuge/web';

/**
 * The SPA's failures are the kit's `ServiceError`s (the client, the contract client and `readDav` all reject with one), so
 * these readers answer for every call site. The decoding itself (envelope, legacy shapes, truncation) is the kit's.
 */
describe('failure readers', () => {
  it('reads the status and the server type off a ServiceError', () => {
    expect(getBackendErrorStatus(new ConflictError('x'))).toBe(409);
    expect(getBackendErrorType(new ConflictError('x'))).toBe('Conflict');
  });

  it('answers null for anything that is not an API failure', () => {
    expect(getBackendErrorType(new Error('plain'))).toBeNull();
    expect(getBackendErrorType('string')).toBeNull();
    expect(getBackendErrorStatus(new Error('plain'))).toBeNull();
    expect(getBackendErrorStatus(undefined)).toBeNull();
  });
});

describe('readDav', () => {
  it('accepts 207, which is a DAV success', async () => {
    // `Response.ok` is false for 207, so treating it as an error would break
    // every PROPFIND.
    expect(await readDav(new Response('<multistatus/>', { status: 207 }))).toBe('<multistatus/>');
  });

  it('accepts 200', async () => {
    expect(await readDav(new Response('body', { status: 200 }))).toBe('body');
  });

  it('throws the kit ServiceError for a DAV failure, with the backend status and type', async () => {
    const body = JSON.stringify({ Exception: { Type: 'Forbidden', Message: 'Read-only credential.' } });
    const error = await readDav(new Response(body, { status: 403 })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ServiceError);
    expect(getBackendErrorStatus(error)).toBe(403);
    expect(getBackendErrorType(error)).toBe('Forbidden');
    expect((error as Error).message).toBe('Read-only credential.');
  });

  it('decodes a plain-text failure, truncated so an HTML login page cannot flood the UI', async () => {
    const error = await readDav(new Response('x'.repeat(2000), { status: 502 })).catch((e: unknown) => e);
    expect(getBackendErrorStatus(error)).toBe(502);
    expect((error as Error).message.length).toBeLessThanOrEqual(501);
  });

  it('tolerates an unreadable failure body', async () => {
    const res = {
      ok: false,
      status: 500,
      headers: new Headers(),
      text: async () => {
        throw new Error('stream error');
      },
    } as unknown as Response;
    const error = await readDav(res).catch((e: unknown) => e);
    expect(getBackendErrorStatus(error)).toBe(500);
  });
});

describe('formatBytes', () => {
  it('scales to a readable unit', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(1024 * 1024)).toBe('1.0 MB');
    expect(formatBytes(1024 * 1024 * 1024)).toBe('1.0 GB');
  });

  it('drops the decimal once the number is large', () => {
    expect(formatBytes(15 * 1024)).toBe('15 KB');
  });

  it('treats a missing value as zero', () => {
    expect(formatBytes(null)).toBe('0 B');
    expect(formatBytes(undefined)).toBe('0 B');
  });
});

describe('formatExpiryTimestamp', () => {
  it('says never for an absent timestamp', () => {
    expect(formatExpiryTimestamp(null)).toBe('Never');
    expect(formatExpiryTimestamp(undefined)).toBe('Never');
  });

  it('describes near-term expiry relatively', () => {
    const now = Math.floor(Date.now() / 1000);
    // The formatter floors a millisecond difference, so a value that sits
    // exactly on a bucket edge can round down by one depending on when the
    // second clock read lands. Assert the unit rather than the exact count.
    expect(formatExpiryTimestamp(now + 30)).toBe('Expires soon');
    expect(formatExpiryTimestamp(now + 20 * 60)).toMatch(/^Expires in (?:19|20)m$/);
    expect(formatExpiryTimestamp(now + 5 * 3600)).toMatch(/^Expires in [45]h$/);
    expect(formatExpiryTimestamp(now + 3 * 86_400)).toMatch(/^Expires in [23]d$/);
  });

  it('picks the right unit for each magnitude', () => {
    // Exact-count assertions are only stable away from a bucket boundary.
    const now = Math.floor(Date.now() / 1000);
    expect(formatExpiryTimestamp(now + 90)).toMatch(/^Expires in 1m$/);
    expect(formatExpiryTimestamp(now + 45 * 60)).toMatch(/^Expires in (44|45)m$/);
    // 30 hours is 1.25 days, so it belongs in the day bucket, not the hour one.
    expect(formatExpiryTimestamp(now + 30 * 3600)).toMatch(/^Expires in 1d$/);
  });

  it('reports an already-elapsed timestamp as expiring soon', () => {
    expect(formatExpiryTimestamp(Math.floor(Date.now() / 1000) - 10)).toBe('Expires soon');
  });

  it('switches to a date past 30 days', () => {
    const far = Math.floor(Date.now() / 1000) + 90 * 86_400;
    expect(formatExpiryTimestamp(far)).toMatch(/^Expires /);
    expect(formatExpiryTimestamp(far)).not.toMatch(/Expires in/);
  });
});

describe('resolveLocale', () => {
  it('defaults to English for an absent tag', () => {
    expect(resolveLocale()).toBe('en');
    expect(resolveLocale(null)).toBe('en');
    expect(resolveLocale('')).toBe('en');
  });
});

describe('dav path helpers', () => {
  it('joins without doubling separators', () => {
    expect(joinDavPath('', 'a')).toBe('a');
    expect(joinDavPath('a/b', 'c')).toBe('a/b/c');
    expect(joinDavPath('/a/', '/b')).toBe('a/b');
  });

  it('walks to the parent and reports the root as null', () => {
    expect(parentDavPath('a/b/c')).toBe('a/b');
    expect(parentDavPath('a')).toBe('');
    expect(parentDavPath('')).toBeNull();
    expect(parentDavPath('/')).toBeNull();
  });
});

describe('parseMultistatus self-response handling', () => {
  const listing = (hrefs: string[]) =>
    `<multistatus xmlns="DAV:">${hrefs
      .map((h) => `<response><href>${h}</href><propstat><prop><resourcetype/></prop><status>HTTP/1.1 200 OK</status></propstat></response>`)
      .join('')}</multistatus>`;

  it('drops the listed collection itself', () => {
    // A Depth:1 listing includes the collection, which is not a child.
    const entries = parseMultistatus(listing(['/', '/a.txt']), '');
    expect(entries.map((e) => e.name)).toEqual(['a.txt']);
  });

  it('drops the self entry at a nested path', () => {
    const entries = parseMultistatus(listing(['/dir/', '/dir/b.txt']), 'dir');
    expect(entries.map((e) => e.name)).toEqual(['b.txt']);
  });

  it('orders collections before files', () => {
    const xml = `<multistatus xmlns="DAV:">
      <response><href>/z.txt</href><propstat><prop><resourcetype/></prop><status>HTTP/1.1 200 OK</status></propstat></response>
      <response><href>/a/</href><propstat><prop><resourcetype><collection/></resourcetype></prop><status>HTTP/1.1 200 OK</status></propstat></response>
    </multistatus>`;
    expect(parseMultistatus(xml, '').map((e) => e.name)).toEqual(['a', 'z.txt']);
  });

  it('orders names case-insensitively within a group', () => {
    expect(parseMultistatus(listing(['/B.txt', '/a.txt']), '').map((e) => e.name)).toEqual(['a.txt', 'B.txt']);
  });

  it('returns nothing for an empty or non-DAV body', () => {
    expect(parseMultistatus('', '')).toEqual([]);
    expect(parseMultistatus('<html>denied</html>', '')).toEqual([]);
  });
});

describe('cn', () => {
  it('joins class names and drops falsy values', () => {
    expect(cn('a', 'b')).toBe('a b');
    expect(cn('a', false, undefined, 'b')).toBe('a b');
    expect(cn()).toBe('');
  });
});

/** A server type this SPA has no translation for. */
class UnmappedError extends ServiceError {
  constructor() {
    super(400, 'SomethingNew', 'x');
  }
}

describe('toLocalizedErrorMessage', () => {
  // Backend `Message` values are English by design, so a typed error resolves to
  // a localized `errors.backend.*` string. Raw backend English must never reach
  // the notice bar.
  const t = vi.fn((key: string, fallback: string) => `t(${key})|${fallback}`);

  it('maps a known type to its i18n key and English fallback', () => {
    expect(toLocalizedErrorMessage(t, new NotFoundError('Backend not found'), 'errors.generic', 'Generic.')).toBe(
      't(errors.backend.notFound)|Not Found.',
    );
  });

  it('covers every mapped type with both a key and a fallback', () => {
    // A type with a key but no fallback would render an empty string whenever
    // the translation bundle is missing that key.
    for (const type of Object.keys(BACKEND_TYPE_TO_I18N_KEY)) {
      expect(BACKEND_TYPE_TO_FALLBACK[type], type).toBeTruthy();
    }
  });

  it('has an i18n key and fallback for every type the router can emit', () => {
    // The router's `Exception.Type` values are a wire contract; an unmapped one
    // silently degrades to the generic message.
    for (const type of [
      'BadRequest',
      'Unauthorized',
      'Forbidden',
      'NotFound',
      'Conflict',
      'PayloadTooLarge',
      'RateLimited',
      'MethodNotAllowed',
      'InternalServerError',
    ]) {
      expect(BACKEND_TYPE_TO_I18N_KEY[type], type).toBeTruthy();
    }
  });

  it('falls back for an unmapped type', () => {
    expect(toLocalizedErrorMessage(t, new UnmappedError(), 'errors.generic', 'Generic.')).toBe(
      't(errors.generic)|Generic.',
    );
  });

  it('falls back for a non-API failure', () => {
    expect(toLocalizedErrorMessage(t, new Error('boom'), 'errors.generic', 'Generic.')).toBe('t(errors.generic)|Generic.');
  });

  it('falls back for a failure with no server type', () => {
    // A proxied HTML login page yields a BackendError with no Exception.Type.
    expect(toLocalizedErrorMessage(t, new Error('<html>'), 'errors.generic', 'Generic.')).toBe(
      't(errors.generic)|Generic.',
    );
  });
});
