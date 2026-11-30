import type { RateLimitRule } from '@rexezuge/http/hono';

/**
 * Table-driven rate-limit registry, handed to `createApiApp`.
 *
 * All buckets are per-isolate token buckets. The router is stateless (no cron triggers and no Durable Objects), so there is
 * no cross-isolate backstop; these limits bound per-isolate abuse and are a speed bump, not a control. Edit this table, not
 * the worker, to tune limits.
 *
 * `/user/*` rules are keyed on the authenticated identity and run after auth. The WebDAV protocol plane has no Access
 * identity (native clients send per-bucket Basic credentials), so it is keyed on the trusted connecting IP and runs before
 * auth.
 */
const RATE_LIMIT_DEFS: readonly RateLimitRule<Env>[] = [
  // Backend registration is the only endpoint that creates a new outbound network destination, so it needs the tightest
  // mutating-endpoint budget: each accepted request also triggers a live health probe from Worker egress.
  { path: '/user/backends', windowMs: 60_000, max: 10, keyPrefix: 'backends-create' },
  { path: '/user/backends/*', windowMs: 60_000, max: 30, keyPrefix: 'backends-write' },
  { path: '/user/volumes*', windowMs: 60_000, max: 60, keyPrefix: 'volumes' },
  { path: '/user/me', windowMs: 60_000, max: 120, keyPrefix: 'user-me' },
  { path: '/:owner/:volume/*', windowMs: 60_000, max: 600, keyPrefix: 'webdav', key: 'ip', exclude: ['/user/'] },
];

export { RATE_LIMIT_DEFS };
