import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { HealthRegistry, startHealthServer } from './health.js';

const never = () => new Promise<never>(() => undefined);

describe('HealthRegistry', () => {
  it('is ready when every check passes', async () => {
    const report = await new HealthRegistry()
      .register('db', () => Promise.resolve('ok'))
      .register('redis', () => Promise.resolve('PONG'))
      .readiness();
    expect(report.status).toBe('ok');
    expect(report.checks.db?.ok).toBe(true);
  });

  it('is not ready when one check fails, and hides the error detail', async () => {
    const report = await new HealthRegistry()
      .register('db', () => Promise.resolve('ok'))
      .register('redis', () => Promise.reject(new Error('connect ECONNREFUSED 10.0.0.5:6379')))
      .readiness();
    expect(report.status).toBe('fail');
    expect(report.checks.redis).toMatchObject({ ok: false, error: 'error' });
    expect(JSON.stringify(report)).not.toContain('10.0.0.5');
  });

  it('times out a hanging check instead of hanging the probe', async () => {
    const started = Date.now();
    const report = await new HealthRegistry(undefined, 50).register('broker', never).readiness();
    expect(report.checks.broker).toMatchObject({ ok: false, error: 'timeout' });
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('startHealthServer', () => {
  let server: Server | undefined;
  afterEach(
    () => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())),
  );

  async function start(registry: HealthRegistry): Promise<string> {
    server = await startHealthServer({ registry, port: 0, host: '127.0.0.1' });
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it('answers /healthz while a dependency is down, and /readyz with 503', async () => {
    const base = await start(new HealthRegistry(undefined, 50).register('db', never));
    const health = await fetch(`${base}/healthz`);
    expect(health.status).toBe(200);
    const ready = await fetch(`${base}/readyz`);
    expect(ready.status).toBe(503);
    expect(await ready.json()).toMatchObject({
      status: 'fail',
      checks: { db: { error: 'timeout' } },
    });
  });

  it('answers /readyz with 200 when ready, and 404 for other paths', async () => {
    const base = await start(new HealthRegistry().register('db', () => Promise.resolve(1)));
    expect((await fetch(`${base}/readyz`)).status).toBe(200);
    expect((await fetch(`${base}/nope`)).status).toBe(404);
  });
});
