import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { pathToFileURL } from 'node:url';
import { defineWebViteConfig } from '@rexezuge/tooling/vite';

/**
`apps/web`, as an absolute file URL.

`pnpm --filter @durable-dav-router/web build` runs the script with the *package* directory as the working directory, and the
kit's shell-embed plugin resolves its paths against `process.cwd()` unless `root` is given, so the root is pinned here rather
than assumed. Absolute, because the plugin resolves a relative root against `process.cwd()` too.
*/
const APP_WEB = pathToFileURL(import.meta.dirname).href;

const API_TARGET = 'http://localhost:8787';

export default defineWebViteConfig({
  plugins: [react(), tailwindcss()],
  proxy: {
    // `origin: true` rewrites `Origin` / `Referer` to the worker's origin, so a local `/user` mutation passes the worker's
    // origin guard (development only; the kit refuses it for a non-loopback target).
    '/user': { target: API_TARGET, changeOrigin: true, origin: true },
    '/health': { target: API_TARGET, changeOrigin: true },
  },
  spaShell: {
    root: APP_WEB,
    path: '../api/src/generated/spa-shell.ts',
  },
});
