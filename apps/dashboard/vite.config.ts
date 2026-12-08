import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

const schema = fileURLToPath(new URL('../../packages/schema/bundle.ts', import.meta.url));
const checks = fileURLToPath(new URL('../../packages/schema/checks.ts', import.meta.url));
const criteria = fileURLToPath(new URL('../../packages/schema/criteria.ts', import.meta.url));
const journey = fileURLToPath(new URL('../../packages/schema/journey.ts', import.meta.url));

// The server serves dist/ from VGATE_DASHBOARD_DIR with an SPA fallback; the API is same-origin under /api/v1.
// In development the API is proxied to a running server (VGATE_API, default http://localhost:8080).
export default defineConfig({
  plugins: [react()],
  // The more specific alias first: a string alias also matches the paths below it.
  resolve: {
    alias: [
      { find: '@vgate/schema/checks', replacement: checks },
      { find: '@vgate/schema/criteria', replacement: criteria },
      { find: '@vgate/schema/journey', replacement: journey },
      { find: '@vgate/schema', replacement: schema },
    ],
  },
  server: {
    port: 5173,
    fs: { allow: ['.', '../../packages/schema'] },
    proxy: { '/api': { target: process.env.VGATE_API ?? 'http://localhost:8080', changeOrigin: false } },
  },
  build: { outDir: 'dist', sourcemap: true, assetsInlineLimit: 0, target: 'es2022' },
  test: { include: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'e2e/support/**/*.test.ts'], environment: 'node' },
});
