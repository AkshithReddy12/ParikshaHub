import { loadConfig, type ConfigError } from '@ph/platform';
import { describe, expect, it } from 'vitest';
import { allocationEnvSchema, allocationWorkerEnvSchema } from './start.js';

const base = { REDIS_URL: 'redis://localhost:6379', AMQP_URL: 'amqp://ph:ph@localhost:5672' };
const api = { ...base, INTERNAL_IDENTITY_SECRET: 'local-internal-identity-secret' };
const worker = {
  ...base,
  S3_ENDPOINT: 'http://objectstore:8333',
  S3_ACCESS_KEY: 'ph_allocation_local',
  S3_SECRET_KEY: 'ph_allocation_local_secret',
};

const problems = (fn: () => unknown) => {
  try {
    fn();
  } catch (err) {
    return (err as ConfigError).problems;
  }
  return [];
};

describe('allocation settings', () => {
  it('accepts the compose defaults locally', () => {
    expect(loadConfig(allocationEnvSchema, api).ALLOCATION_QUEUE).toBe('allocation.events');
    expect(loadConfig(allocationWorkerEnvSchema, worker)).toMatchObject({
      S3_BUCKET_ALLOCATION: 'ph-allocation',
      ALLOCATION_CHUNK_SIZE: 5_000,
    });
  });

  it('refuses the public default secrets when deployed', () => {
    expect(problems(() => loadConfig(allocationEnvSchema, { ...api, DEPLOYED: 'true' }))).toEqual([
      'INTERNAL_IDENTITY_SECRET: must not be the local default when deployed (DEPLOYED=true)',
    ]);
    expect(
      problems(() => loadConfig(allocationWorkerEnvSchema, { ...worker, DEPLOYED: 'true' })),
    ).toEqual(['S3_SECRET_KEY: must not be the local default when deployed (DEPLOYED=true)']);
  });
});
