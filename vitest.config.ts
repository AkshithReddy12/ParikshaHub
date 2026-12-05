import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['{packages,services,simulators}/*/src/**/*.test.ts', 'tests/**/*.test.ts'],
    environment: 'node',
    clearMocks: true,
  },
});
