import { ConfigError, loadConfig } from '@ph/platform';
import { describe, expect, it } from 'vitest';
import { gatewayEnvSchema } from './config.js';

const base = {
  REDIS_URL: 'redis://localhost:6379',
  INTERNAL_IDENTITY_SECRET: 'sixteen-chars-or-more',
};

describe('gateway settings', () => {
  it('applies defaults', () => {
    expect(loadConfig(gatewayEnvSchema, base)).toMatchObject({
      SESSION_TTL_MINUTES: 60,
      LOGIN_RATE_LIMIT_PER_MINUTE: 10,
      SEED_DEMO_USERS: false,
      TRUST_PROXY: false,
    });
  });

  it('refuses demo users in production and seeding without a password', () => {
    expect(() =>
      loadConfig(gatewayEnvSchema, {
        ...base,
        NODE_ENV: 'production',
        SEED_DEMO_USERS: 'true',
        DEMO_PASSWORD: 'x'.repeat(12),
      }),
    ).toThrow(/SEED_DEMO_USERS/);
    expect(() => loadConfig(gatewayEnvSchema, { ...base, SEED_DEMO_USERS: 'true' })).toThrow(
      /DEMO_PASSWORD/,
    );
  });

  it('refuses a short identity secret', () => {
    expect(() =>
      loadConfig(gatewayEnvSchema, { ...base, INTERNAL_IDENTITY_SECRET: 'short' }),
    ).toThrow(ConfigError);
  });
});
