import { defineWebVitestConfig } from '@rexezuge/tooling/vitest-web';

/**
 * The SPA's test and coverage gate (`defineWebVitestConfig`: jsdom for every file, bounded threads, every SPA suite shape).
 *
 * Split from `vitest.config.mts` (the worker and the packages) because one number could not honestly describe both halves.
 * Both floors only go up; `pnpm run test:web` runs this one with coverage.
 *
 * Floors: measured 55.8 / 52.3 / 54.1 / 56.5 before the adoption.
 */
export default defineWebVitestConfig({
  scope: '@durable-dav-router',
  root: new URL('.', import.meta.url).href,
  thresholds: { statements: 55, branches: 52, functions: 54, lines: 56 },
});
