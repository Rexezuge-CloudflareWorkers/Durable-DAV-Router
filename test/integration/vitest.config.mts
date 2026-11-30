import { defineConfig } from 'vitest/config';
import { cloudflareTest, cloudflarePool } from '@cloudflare/vitest-pool-workers';
import { fileURLToPath } from 'node:url';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { workspaceAliases } from '@rexezuge/tooling/vitest-aliases';

// The workspace alias table is the kit's (`@rexezuge/tooling`'s `workspaceAliases`), so the integration suite resolves
// `@durable-dav-router/*` exactly as the unit suite does: a suite resolving a workspace import differently from its sibling
// fails in a way that looks like a product bug.
const migrationsDir = path.resolve(fileURLToPath(new URL('../../migrations', import.meta.url)));
const migrationFiles = readdirSync(migrationsDir)
  .filter((f) => f.endsWith('.sql'))
  // Explicit numeric collation: `0001`, `0002`, … must apply in order, and a
  // default string sort is locale-dependent.
  .sort((a, b) => a.localeCompare(b, 'en'));
// Per-file map, not one concatenated blob: a test that seeds data *between*
// migrations (the cascade-wipe regression) needs to stop at a boundary.
const migrationMap: Record<string, string> = Object.fromEntries(
  migrationFiles.map((f) => [f, readFileSync(path.resolve(migrationsDir, f), 'utf8')]),
);

export default defineConfig({
  define: {
    __INTEGRATION_MIGRATIONS__: JSON.stringify(migrationMap),
  },
  plugins: [
    cloudflareTest({
      wrangler: {
        configPath: './test/integration/wrangler.test.jsonc',
      },
    }),
  ],
  test: {
    globals: true,
    include: ['test/integration/**/*.int.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov', 'html'],
      reportsDirectory: './coverage-integration',
      include: ['apps/api/src/**/*.ts', 'packages/**/src/**/*.ts'],
      exclude: ['**/*.test.ts', '**/*.int.test.ts', '**/*.d.ts', '**/index.ts', '**/types.d.ts'],
    },
    pool: cloudflarePool({
      wrangler: {
        configPath: './test/integration/wrangler.test.jsonc',
      },
    }),
  },
  ssr: {
    noExternal: ['hono', 'chanfana', '@durable-dav-router'],
  },
  resolve: {
    alias: workspaceAliases({
      scope: '@durable-dav-router',
      root: new URL('../../', import.meta.url).href,
      mocks: [],
    }),
  },
});
