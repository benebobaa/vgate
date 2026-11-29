import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

const schema = fileURLToPath(new URL('../../packages/schema/bundle.ts', import.meta.url));

// The server serves dist/ from VGATE_DASHBOARD_DIR with an SPA fallback; the API is same-origin under /api/v1.
// In development the API is proxied to a running server (VGATE_API, default http://localhost:8080).
export default defineConfig({
  plugins: [react()],
  resolve: { alias: { '@vgate/schema': schema } },
  server: {
    port: 5173,
    fs: { allow: ['.', '../../packages/schema'] },
    proxy: { '/api': { target: process.env.VGATE_API ?? 'http://localhost:8080', changeOrigin: false } },
  },
  build: { outDir: 'dist', sourcemap: true, assetsInlineLimit: 0, target: 'es2022' },
  test: { include: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'e2e/support/**/*.test.ts'], environment: 'node' },
});
