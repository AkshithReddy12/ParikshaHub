import { randomBytes } from 'node:crypto';
import { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ClockOverrideDisabledError, RedisClock } from './clock.js';
import { HealthRegistry, redisCheck } from './health.js';

const REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379';
const HOUR = 3_600_000;

describe('RedisClock (needs the Redis container)', () => {
  // A unique key per run, so the test never moves the shared platform clock.
  const key = `ph:test:clock:${randomBytes(4).toString('hex')}`;
  const connections: Redis[] = [];
  const connect = (): Redis => {
    const redis = new Redis(REDIS_URL, { lazyConnect: false, maxRetriesPerRequest: 1 });
    connections.push(redis);
    return redis;
  };
  let a: RedisClock;
  let b: RedisClock;

  beforeAll(async () => {
    a = await RedisClock.start({
      redis: connect(),
      subscriber: connect(),
      key,
      allowOverride: true,
    });
    b = await RedisClock.start({
      redis: connect(),
      subscriber: connect(),
      key,
      allowOverride: true,
    });
  });

  afterAll(async () => {
    await a?.stop();
    await b?.stop();
    await connections[0]?.del(key);
    connections.forEach((c) => c.disconnect());
  });

  it('starts in real time when nothing is stored', () => {
    expect(Math.abs(a.nowMs() - Date.now())).toBeLessThan(1000);
    expect(a.state().mode).toBe('real');
  });

  it("shows one process's change to every other process", async () => {
    await a.change({ mode: 'frozen', at: '2027-03-01T09:00:00Z' });
    await vi.waitFor(() => expect(b.now().toISOString()).toBe('2027-03-01T09:00:00.000Z'));
  });

  it('advances from the stored time, so a "callback one hour late" is one call', async () => {
    await b.change({ mode: 'frozen', advanceMs: HOUR });
    await vi.waitFor(() => expect(a.now().toISOString()).toBe('2027-03-01T10:00:00.000Z'));
  });

  it('returns to real time on reset', async () => {
    await a.change({ mode: 'real' });
    await vi.waitFor(() => expect(b.state().mode).toBe('real'));
    expect(Math.abs(b.nowMs() - Date.now())).toBeLessThan(1000);
  });

  it('ignores a stored override and refuses changes when test control is off', async () => {
    await a.change({ mode: 'frozen', at: '2030-01-01T00:00:00Z' });
    const warnings: unknown[] = [];
    const logger = { warn: (obj: unknown) => warnings.push(obj) } as unknown as Logger;
    const prod = await RedisClock.start({
      redis: connect(),
      subscriber: connect(),
      key,
      allowOverride: false,
      logger,
    });
    try {
      expect(prod.state().mode).toBe('real');
      expect(Math.abs(prod.nowMs() - Date.now())).toBeLessThan(1000);
      expect(warnings).toEqual([expect.objectContaining({ storedMode: 'frozen' })]);
      await expect(prod.change({ mode: 'offset', advanceMs: 1 })).rejects.toThrow(
        ClockOverrideDisabledError,
      );
    } finally {
      await prod.stop();
      await a.change({ mode: 'real' });
    }
  });

  it('reports Redis as ready through a health check', async () => {
    const report = await new HealthRegistry().register('redis', redisCheck(connect())).readiness();
    expect(report.status).toBe('ok');
  });
});
