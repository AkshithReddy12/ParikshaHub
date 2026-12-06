import { defineConfig } from 'vitest/config';
import { BaseSequencer, type TestSpecification } from 'vitest/node';

/**
 * e2e scenarios build on each other (candidates pay, then get seats, then cards): run them one by one, by name, except
 * that the files listed in LATER run after the others, in that order (Scenario 3 cancels a centre whose cards Scenario 4
 * drew; the controller's browser test follows a candidate Scenario 3 moved; the board administrator's changes the
 * catalog after everything else).
 */
const LATER = ['scenario3-', 'web-controller', 'web-admin'];
const later = (f: TestSpecification) => {
  const name = f.moduleId.split(/[\\/]/).at(-1)!;
  return LATER.findIndex((prefix) => name.startsWith(prefix));
};
class E2eByName extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const sorted = await super.sort(files);
    const e2e = (f: TestSpecification) => f.project.name === 'e2e';
    return [
      ...sorted.filter((f) => !e2e(f)),
      ...sorted
        .filter(e2e)
        .sort((a, b) => later(a) - later(b) || a.moduleId.localeCompare(b.moduleId)),
    ];
  }
}

const sources = ['{packages,services,simulators}/*/src/**', 'apps/web/src/**', 'tests/**'];

export default defineConfig({
  // Resolve workspace packages to their TypeScript source, so tests never run a stale dist/ build.
  resolve: { conditions: ['@ph/source'] },
  ssr: { resolve: { conditions: ['@ph/source'] } },
  test: {
    environment: 'node',
    clearMocks: true,
    sequence: { sequencer: E2eByName },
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
          // Room to wait out the login rate limit once (tests/e2e/login.ts).
          testTimeout: 100_000,
          fileParallelism: false,
        },
      },
    ],
  },
});
