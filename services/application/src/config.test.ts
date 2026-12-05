import { loadConfig, type ConfigError } from '@ph/platform';
import { describe, expect, it } from 'vitest';
import { applicationEnvSchema } from './start.js';

const local = {
  REDIS_URL: 'redis://localhost:6379',
  AMQP_URL: 'amqp://ph:ph@localhost:5672',
  INTERNAL_IDENTITY_SECRET: 'local-internal-identity-secret',
  MOBILE_ENCRYPTION_KEY: '6c6f63616c2d6d6f62696c652d6b65792d6e6f742d666f722d70726f64756374',
  FIELD_ENCRYPTION_KEY: '6c6f63616c2d6669656c642d6b65792d2d6e6f742d666f722d70726f64756374',
  S3_ENDPOINT: 'http://objectstore:8333',
  S3_PUBLIC_ENDPOINT: 'http://localhost:8333',
  S3_ACCESS_KEY: 'ph_application_local',
  S3_SECRET_KEY: 'ph_application_local_secret',
};

describe('application settings', () => {
  it('accepts the compose defaults locally', () => {
    expect(loadConfig(applicationEnvSchema, local).DEPLOYED).toBe(false);
  });

  it('refuses the public default keys and secrets when deployed', () => {
    let error: unknown;
    try {
      loadConfig(applicationEnvSchema, { ...local, DEPLOYED: 'true' });
    } catch (err) {
      error = err;
    }
    expect((error as ConfigError).problems.map((p) => p.split(':')[0])).toEqual([
      'INTERNAL_IDENTITY_SECRET',
      'MOBILE_ENCRYPTION_KEY',
      'FIELD_ENCRYPTION_KEY',
      'S3_SECRET_KEY',
    ]);
    expect(
      loadConfig(applicationEnvSchema, {
        ...local,
        DEPLOYED: 'true',
        INTERNAL_IDENTITY_SECRET: 'a-generated-identity-secret-1234',
        MOBILE_ENCRYPTION_KEY: 'ab'.repeat(32),
        FIELD_ENCRYPTION_KEY: 'cd'.repeat(32),
        S3_SECRET_KEY: 'generated-s3-secret',
      }).DEPLOYED,
    ).toBe(true);
  });
});
