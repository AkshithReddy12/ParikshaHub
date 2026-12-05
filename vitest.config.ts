import { defineConfig } from 'vitest/config';

const sources = ['{packages,services,simulators}/*/src/**', 'tests/**'];

export default defineConfig({
  // Resolve workspace packages to their TypeScript source, so tests never run a stale dist/ build.
  resolve: { conditions: ['@ph/source'] },
  ssr: { resolve: { conditions: ['@ph/source'] } },
  test: {
    environment: 'node',
    clearMocks: true,
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: sources.map((s) => `${s}/*.test.ts`),
          exclude: ['**/*.int.test.ts', '**/*.e2e.test.ts', '**/node_modules/**'],
        },
      },
      {
        // Needs the Postgres and Redis containers: docker compose up -d postgres redis
        extends: true,
        test: {
          name: 'integration',
          include: sources.map((s) => `${s}/*.int.test.ts`),
          testTimeout: 20_000,
          hookTimeout: 30_000,
        },
      },
      {
        // Against the running stack: pnpm run up, then pnpm test:e2e (E2E_BASE_URL overrides the address).
        extends: true,
        test: {
          name: 'e2e',
          include: ['tests/e2e/**/*.e2e.test.ts'],
          testTimeout: 30_000,
        },
      },
    ],
  },
});
