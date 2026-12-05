import { ConfigError, loadConfig } from '@ph/platform';
import { describe, expect, it } from 'vitest';
import { LOCAL_DEMO_PASSWORD, LOCAL_IDENTITY_SECRET, gatewayEnvSchema } from './config.js';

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

  it('refuses the local default secrets when deployed (TRUST_PROXY=true), and allows them locally', () => {
    const local = {
      ...base,
      INTERNAL_IDENTITY_SECRET: LOCAL_IDENTITY_SECRET,
      SEED_DEMO_USERS: 'true',
      DEMO_PASSWORD: LOCAL_DEMO_PASSWORD,
    };
    expect(loadConfig(gatewayEnvSchema, local).TRUST_PROXY).toBe(false);
    expect(() => loadConfig(gatewayEnvSchema, { ...local, TRUST_PROXY: 'true' })).toThrow(
      /INTERNAL_IDENTITY_SECRET[\s\S]*DEMO_PASSWORD|DEMO_PASSWORD[\s\S]*INTERNAL_IDENTITY_SECRET/,
    );
    expect(() =>
      loadConfig(gatewayEnvSchema, {
        ...local,
        TRUST_PROXY: 'true',
        INTERNAL_IDENTITY_SECRET: 'a-generated-secret-value',
      }),
    ).toThrow(/DEMO_PASSWORD/);
    // DEPLOYED=true (set on every container of a deployment) refuses them too.
    expect(() => loadConfig(gatewayEnvSchema, { ...local, DEPLOYED: 'true' })).toThrow(
      /INTERNAL_IDENTITY_SECRET/,
    );
    expect(
      loadConfig(gatewayEnvSchema, {
        ...local,
        TRUST_PROXY: 'true',
        INTERNAL_IDENTITY_SECRET: 'a-generated-secret-value',
        DEMO_PASSWORD: 'a-generated-password',
      }).TRUST_PROXY,
    ).toBe(true);
  });

  it('refuses a short identity secret', () => {
    expect(() =>
      loadConfig(gatewayEnvSchema, { ...base, INTERNAL_IDENTITY_SECRET: 'short' }),
    ).toThrow(ConfigError);
  });
});
