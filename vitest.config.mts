import { defineUnitVitestConfig } from '@rexezuge/tooling/vitest';

/**
 * The worker-and-packages test and coverage gate (`defineUnitVitestConfig`: the workspace alias table, the `cloudflare:*`
 * mock aliases and the coverage block that reports every matching file whether or not a test imported it).
 *
 * The SPA has its own gate in `vitest.web.config.mts`: one number could not honestly describe both halves, so each ratchets
 * on its own and neither floor may go down. `pnpm run test:coverage` is this half and `pnpm run test:web` is the SPA half.
 *
 * Floors: measured 89.7 / 82.1 / 89.8 / 92.2 (statements / branches / functions / lines) before the adoption.
 */
export default defineUnitVitestConfig({
  scope: '@durable-dav-router',
  root: new URL('.', import.meta.url).href,
  thresholds: { statements: 88, branches: 80, functions: 88, lines: 91 },
});
