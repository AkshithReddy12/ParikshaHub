import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/**
 * `pnpm --filter @ph/web dev` serves the app on :5173 and sends /api to the gateway (the running stack, or
 * WEB_API_TARGET). The production build goes to dist/, which the gateway serves on its own origin (WEB_DIST).
 */
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { '/api': process.env.WEB_API_TARGET ?? 'http://localhost:8080' },
  },
  build: { outDir: 'dist', sourcemap: true },
});
