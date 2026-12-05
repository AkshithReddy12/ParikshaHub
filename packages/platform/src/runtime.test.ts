import { describe, expect, it } from 'vitest';
import { createLogger } from './logger.js';
import { componentEnv, runComponents, type Component } from './runtime.js';

const logger = createLogger({ service: 'test', level: 'silent' });

describe('runComponents', () => {
  it('gives each component in a bundle its own PORT_<NAME>, falling back to PORT', async () => {
    const seen: Record<string, string | undefined> = {};
    const starter = (name: string) => (env: NodeJS.ProcessEnv) => {
      seen[name] = env.PORT;
      return Promise.resolve<Component>({ name, stop: () => Promise.resolve() });
    };
    await runComponents(
      ['gateway', 'public-read', 'history'],
      {
        gateway: starter('gateway'),
        'public-read': starter('public-read'),
        history: starter('history'),
      },
      logger,
      { PORT: '3000', PORT_GATEWAY: '8080', PORT_PUBLIC_READ: '3002' },
    );
    expect(seen).toEqual({ gateway: '8080', 'public-read': '3002', history: '3000' });
    expect(componentEnv('echo', { PORT: '1' }).PORT).toBe('1');
  });

  it('refuses an empty or unknown component list', async () => {
    await expect(runComponents([], {}, logger, {})).rejects.toThrow(/PH_COMPONENTS/);
    await expect(runComponents(['nope'], {}, logger, {})).rejects.toThrow(/unknown: nope/);
  });
});
