import preact from '@preact/preset-vite';
import { defineConfig } from 'vite';

// The page is a static SPA; the Node server owns /api and serves dist/web in
// production. In dev, Vite serves the page and proxies /api to the server.
// host: the page and its HMR socket answer on every interface, so a phone or
// another laptop can open the dev build. Vite refuses a Host it does not know:
// name yours in DEV_ALLOWED_HOSTS (comma-separated, e.g. `.ts.net`).
// strictPort: a fixed port, failing loudly over drifting.
export default defineConfig({
  root: 'web',
  plugins: [preact()],
  build: { outDir: '../dist/web', emptyOutDir: true },
  server: { host: true, port: 5180, strictPort: true, allowedHosts: (process.env.DEV_ALLOWED_HOSTS ?? '').split(',').map((h) => h.trim()).filter(Boolean), proxy: { '/api': 'http://127.0.0.1:8794', '/profile': 'http://127.0.0.1:8794' } },
  // Tests run quiet; the ones about logging raise the level themselves.
  test: { include: ['../test/**/*.test.ts'], environment: 'node', env: { LOG_LEVEL: 'critical', LOG_FORMAT: 'json' } },
});
