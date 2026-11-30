import reactHooks from 'eslint-plugin-react-hooks';
import { defineRepoLintConfig } from '@rexezuge/tooling/eslint';

/**
 * The family's converged lint configuration.
 *
 * The scope, the layer boundaries (the `apps/api` ban on DAO values, type-only imports allowed) and the strict rules
 * (no `console`, no `jose`, no `hono` outside the http layer) all come from `.rexezuge.jsonc`, so nothing about the repo
 * layout is restated here.
 */
export default [
  ...defineRepoLintConfig({
    tsconfigRootDir: import.meta.dirname,
  }),

  /**
   * The kit deliberately leaves `react-hooks` to the consumer: it is the one plugin whose rules are about a
   * framework rather than about code quality.
   */
  {
    files: ['apps/web/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    rules: reactHooks.configs['recommended-latest'].rules,
  },
];
