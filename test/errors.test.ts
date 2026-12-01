import { describe, expect, it } from 'vitest';
import {
  BadRequestError,
  ConflictError,
  DatabaseError,
  DefaultInternalServerError,
  ForbiddenError,
  InternalServerError,
  MethodNotAllowedError,
  NotFoundError,
  PayloadTooLargeError,
  RateLimitedError,
  ServiceError,
  UnauthorizedError,
} from '@rexezuge/errors';

describe('ServiceError hierarchy', () => {
  // Each error's status and Type string are part of the wire contract: the SPA
  // branches on `Exception.Type`, so a change here is a breaking API change.
  const cases: Array<[string, () => ServiceError, number, string]> = [
    ['BadRequestError', () => new BadRequestError('bad'), 400, 'BadRequest'],
    ['UnauthorizedError', () => new UnauthorizedError('nope'), 401, 'Unauthorized'],
    ['ForbiddenError', () => new ForbiddenError('nope'), 403, 'Forbidden'],
    ['NotFoundError', () => new NotFoundError('gone'), 404, 'NotFound'],
    ['ConflictError', () => new ConflictError('dupe'), 409, 'Conflict'],
    ['PayloadTooLargeError', () => new PayloadTooLargeError('big'), 413, 'PayloadTooLarge'],
    ['RateLimitedError', () => new RateLimitedError(), 429, 'RateLimited'],
    ['MethodNotAllowedError', () => new MethodNotAllowedError(), 405, 'MethodNotAllowed'],
  ];

  for (const [name, make, status, type] of cases) {
    it(`${name} maps to ${status} ${type}`, () => {
      const error = make();
      expect(error).toBeInstanceOf(ServiceError);
      // The kit's taxonomy: the status and the catalog key are fields, the
      // wire envelope reads them straight off the error.
      expect(error.status).toBe(status);
      expect(error.type).toBe(type);
    });
  }

  it('carries its own message', () => {
    expect(new NotFoundError('Backend not found').message).toBe('Backend not found');
  });

  it('supplies a default message when none is given', () => {
    // `rateLimit` constructs RateLimitedError with no argument, so a default has
    // to be a usable client-facing sentence rather than an empty string.
    const defaults: Array<[string, () => ServiceError]> = [
      ['RateLimitedError', () => new RateLimitedError()],
      ['BadRequestError', () => new BadRequestError()],
      ['UnauthorizedError', () => new UnauthorizedError()],
      ['ForbiddenError', () => new ForbiddenError()],
      ['NotFoundError', () => new NotFoundError()],
      ['ConflictError', () => new ConflictError()],
      ['PayloadTooLargeError', () => new PayloadTooLargeError()],
      ['MethodNotAllowedError', () => new MethodNotAllowedError()],
    ];
    for (const [name, make] of defaults) {
      const message = make().message;
      expect(typeof message, name).toBe('string');
      expect(message.trim().length, name).toBeGreaterThan(0);
    }
  });

  it('is catchable as Error', () => {
    const error = new BadRequestError('x');
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('x');
  });
});

describe('DatabaseError', () => {
  it('reports 500 and marks itself non-retryable by default', () => {
    // A UNIQUE violation will never succeed on retry, so retrying it wastes
    // three round trips and then returns the same failure.
    const error = new DatabaseError('UNIQUE constraint failed: router_backends.owner_email');
    expect(error.status).toBe(500);
    expect(error.retryable).toBe(false);
  });

  it('can be marked retryable for genuinely transient faults', () => {
    expect(new DatabaseError('network', true).retryable).toBe(true);
  });

  it('exposes the underlying driver text for logging', () => {
    // The message is masked on the way out; `ErrorMapper` logs it instead.
    expect(new DatabaseError('no such table: users').message).toBe('no such table: users');
  });
});

describe('InternalServerError', () => {
  it('reports 500', () => {
    expect(new InternalServerError('boom').status).toBe(500);
  });

  it('exposes a shared default instance for masked responses', () => {
    expect(DefaultInternalServerError.type).toBe('InternalServerError');
    expect(DefaultInternalServerError.status).toBe(500);
  });
});
