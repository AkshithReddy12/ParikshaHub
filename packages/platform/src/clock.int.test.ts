import { randomBytes } from 'node:crypto';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { RedisClock } from './clock.js';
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
    a = await RedisClock.start({ redis: connect(), subscriber: connect(), key });
    b = await RedisClock.start({ redis: connect(), subscriber: connect(), key });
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

  it('reports Redis as ready through a health check', async () => {
    const report = await new HealthRegistry().register('redis', redisCheck(connect())).readiness();
    expect(report.status).toBe('ok');
  });
});
