import { ConfigError, loadConfig } from '@ph/platform';
import { describe, expect, it } from 'vitest';
import { catalogEnvSchema } from './start.js';

const local = {
  REDIS_URL: 'redis://localhost:6379',
  AMQP_URL: 'amqp://ph:ph@localhost:5672',
  INTERNAL_IDENTITY_SECRET: 'local-internal-identity-secret',
};

describe('catalog settings', () => {
  it('accepts the compose defaults locally and refuses them when deployed', () => {
    expect(loadConfig(catalogEnvSchema, local)).toMatchObject({
      EXAM_ID: 'EXAM-2026',
      SEED_DEMO_CATALOG: false,
    });
    expect(() => loadConfig(catalogEnvSchema, { ...local, DEPLOYED: 'true' })).toThrow(ConfigError);
  });
});
