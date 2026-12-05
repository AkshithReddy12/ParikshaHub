import { Writable } from 'node:stream';
import type { Express } from 'express';
import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { HealthRegistry } from './health.js';
import { HttpError, createHttpApp, jsonBody, requireIdentity } from './http.js';
import { signIdentity } from './identity.js';
import { createLogger } from './logger.js';
import { closeInjected, inject } from './testing.js';
import { currentTrace } from './trace.js';

const apps: Express[] = [];
afterAll(async () => {
  for (const app of apps) await closeInjected(app);
});

function server(routes: (app: Express) => void) {
  const lines: Record<string, unknown>[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _enc, done) {
      for (const l of chunk.toString().split('\n').filter(Boolean))
        lines.push(JSON.parse(l) as Record<string, unknown>);
      done();
    },
  });
  const logger = createLogger({ service: 'test', destination });
  const app = createHttpApp(
    { logger, health: new HealthRegistry().register('db', () => Promise.resolve()) },
    routes,
  );
  apps.push(app);
  return { app, lines };
}

const PARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('createHttpApp', () => {
  it('continues the caller trace into handlers, logs and response headers', async () => {
    const { app, lines } = server((a) =>
      a.get('/t', async (_req, res) => {
        await tick(1);
        res.json({ traceId: currentTrace()?.traceId });
      }),
    );
    const res = await inject(app, { url: '/t', headers: { traceparent: PARENT } });
    expect(res.json()).toEqual({ traceId: '4bf92f3577b34da6a3ce929d0e0e4736' });
    expect(res.headers['x-trace-id']).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    expect(res.headers.traceparent).toMatch(/^00-4bf92f3577b34da6a3ce929d0e0e4736-/);
    await tick(5);
    expect(lines.find((l) => l.msg === 'request')).toMatchObject({
      trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
      route: '/t',
      status: 200,
    });
  });

  it('keeps the trace through JSON body parsing, and keeps concurrent requests apart', async () => {
    const { app } = server((a) =>
      a.post('/t', ...jsonBody, async (req, res) => {
        await tick(5);
        res.json({ traceId: currentTrace()?.traceId, body: req.body as unknown });
      }),
    );
    const call = () => inject(app, { method: 'POST', url: '/t', payload: { a: 1 } });
    const results = await Promise.all([call(), call(), call(), call()]);
    for (const r of results) {
      expect(r.json()).toEqual({ traceId: r.headers['x-trace-id'], body: { a: 1 } });
    }
    expect(new Set(results.map((r) => r.headers['x-trace-id'])).size).toBe(4);
  });

  it('answers errors in the one error format', async () => {
    const { app } = server((a) => {
      a.get('/http', () => Promise.reject(new HttpError(409, 'WINDOW_CLOSED', 'Window closed')));
      a.get('/zod', () => z.object({ a: z.string() }).parse({}));
      a.get('/boom', () => Promise.reject(new Error('db password=hunter2')));
      a.post('/json', ...jsonBody, (_req, res) => res.json({}));
    });
    const http = await inject(app, { url: '/http' });
    expect(http.statusCode).toBe(409);
    expect(http.json()).toMatchObject({
      error: { code: 'WINDOW_CLOSED', traceId: http.headers['x-trace-id'] },
    });
    const zod = await inject(app, { url: '/zod' });
    expect(zod.statusCode).toBe(422);
    expect(zod.json()).toMatchObject({
      error: { code: 'VALIDATION_FAILED', details: [{ path: 'a' }] },
    });
    const boom = await inject(app, { url: '/boom' });
    expect(boom.statusCode).toBe(500);
    expect(boom.body).not.toContain('hunter2');
    expect((await inject(app, { url: '/missing' })).json()).toMatchObject({
      error: { code: 'NOT_FOUND' },
    });
    const malformed = await inject(app, { method: 'POST', url: '/json', rawBody: '{not json' });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json()).toMatchObject({ error: { code: 'BAD_REQUEST' } });
  });

  it('serves /healthz and /readyz', async () => {
    const { app } = server(() => undefined);
    expect((await inject(app, { url: '/healthz' })).statusCode).toBe(200);
    expect((await inject(app, { url: '/readyz' })).json()).toMatchObject({ status: 'ok' });
  });
});

describe('requireIdentity', () => {
  const secret = 's3cret';
  const admin = { userId: '0193a6f0-7c1e-7b52-9d1e-2f0c4b8e1a11', role: 'BOARD_ADMIN' as const };

  it('accepts a gateway-signed identity, and 401s without one or with a forged one', async () => {
    const { app } = server((a) =>
      a.get('/me', requireIdentity(secret), (req, res) => res.json({ role: req.identity?.role })),
    );
    expect(
      (await inject(app, { url: '/me', headers: signIdentity(admin, secret) })).json(),
    ).toEqual({
      role: 'BOARD_ADMIN',
    });
    expect((await inject(app, { url: '/me' })).statusCode).toBe(401);
    expect(
      (await inject(app, { url: '/me', headers: signIdentity(admin, 'forged') })).statusCode,
    ).toBe(401);
  });

  it('403s a role that is not allowed', async () => {
    const { app } = server((a) =>
      a.get('/admin', requireIdentity(secret, ['BOARD_ADMIN']), (_req, res) =>
        res.json({ ok: true }),
      ),
    );
    const candidate = { ...admin, role: 'CANDIDATE' as const };
    expect(
      (await inject(app, { url: '/admin', headers: signIdentity(candidate, secret) })).statusCode,
    ).toBe(403);
    expect(
      (await inject(app, { url: '/admin', headers: signIdentity(admin, secret) })).statusCode,
    ).toBe(200);
  });
});
