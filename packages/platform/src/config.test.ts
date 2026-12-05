import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ConfigError,
  baseEnvSchema,
  loadConfig,
  loadServiceDbEnv,
  refuseLocalDefaults,
} from './config.js';

const REDIS_URL = 'redis://localhost:6379';

describe('loadConfig', () => {
  it('applies defaults and coerces types', () => {
    const config = loadConfig(baseEnvSchema, {
      REDIS_URL,
      PORT: '8081',
      TEST_CONTROL_ENABLED: 'true',
    });
    expect(config).toEqual({
      NODE_ENV: 'development',
      LOG_LEVEL: 'info',
      TEST_CONTROL_ENABLED: true,
      PORT: 8081,
      REDIS_URL,
      DEPLOYED: false,
    });
  });

  it('refuses a public local default secret only when deployed', () => {
    const schema = refuseLocalDefaults(baseEnvSchema.and(z.object({ SECRET: z.string() })), [
      'SECRET',
    ]);
    const env = { REDIS_URL, SECRET: 'local-payment-sim-secret' };
    expect(loadConfig(schema, env).SECRET).toBe('local-payment-sim-secret');
    expect(() => loadConfig(schema, { ...env, DEPLOYED: 'true' })).toThrow(
      /SECRET: must not be the local default/,
    );
    expect(() => loadConfig(schema, { ...env, NODE_ENV: 'production' })).toThrow(ConfigError);
    expect(loadConfig(schema, { ...env, DEPLOYED: 'true', SECRET: 'generated' }).SECRET).toBe(
      'generated',
    );
  });

  it('treats empty values as unset', () => {
    expect(loadConfig(baseEnvSchema, { REDIS_URL, PORT: '' }).PORT).toBe(3000);
  });

  it('reports every problem at once, by name', () => {
    const run = () => loadConfig(baseEnvSchema, { PORT: 'abc', LOG_LEVEL: 'loud' });
    expect(run).toThrow(ConfigError);
    try {
      run();
    } catch (err) {
      const problems = (err as ConfigError).problems.join('\n');
      expect(problems).toContain('REDIS_URL: required');
      expect(problems).toContain('PORT');
      expect(problems).toContain('LOG_LEVEL');
    }
  });

  it('never echoes a value, so secrets in a malformed setting stay out of logs', () => {
    const schema = z.object({ DATABASE_URL: z.url({ protocol: /^postgres$/ }) });
    expect(() => loadConfig(schema, { DATABASE_URL: 'mysql://user:hunter2@db/x' })).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining('hunter2') as unknown }),
    );
  });

  it('refuses the test-control API in production', () => {
    expect(() =>
      loadConfig(baseEnvSchema, {
        REDIS_URL,
        NODE_ENV: 'production',
        TEST_CONTROL_ENABLED: 'true',
      }),
    ).toThrow(/TEST_CONTROL_ENABLED: must be false when NODE_ENV=production/);
  });
});

describe('loadServiceDbEnv', () => {
  const url = 'postgres://ph_payment:pw@localhost:5432/ph_payment';

  it('reads the service-specific URL and defaults the schema to public', () => {
    expect(loadServiceDbEnv('payment', { DATABASE_URL_PAYMENT: url })).toEqual({
      url,
      schema: 'public',
    });
  });

  it('maps names with dashes to underscores', () => {
    const env = { DATABASE_URL_PUBLIC_READ: url, DB_SCHEMA_PUBLIC_READ: 'public_read' };
    expect(loadServiceDbEnv('public-read', env)).toEqual({ url, schema: 'public_read' });
  });

  it('rejects a missing URL, a non-postgres URL and an unsafe schema name', () => {
    expect(() => loadServiceDbEnv('payment', {})).toThrow(/DATABASE_URL_PAYMENT: required/);
    expect(() => loadServiceDbEnv('payment', { DATABASE_URL_PAYMENT: 'http://x' })).toThrow(
      /postgres/,
    );
    expect(() =>
      loadServiceDbEnv('payment', { DATABASE_URL_PAYMENT: url, DB_SCHEMA_PAYMENT: 'x; drop' }),
    ).toThrow(/SQL identifier/);
  });
});
