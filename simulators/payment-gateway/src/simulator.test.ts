import { createLogger, verifyWebhook, ManualClock } from '@ph/platform';
import { closeInjected, inject } from '@ph/platform/testing';
import type { Express } from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { buildSimulator } from './app.js';

const SECRET = 'sim-secret';
const NOW = Date.parse('2026-12-05T10:00:00Z');

function setup() {
  const sent: { body: string; headers: Record<string, string> }[] = [];
  const sim = buildSimulator({
    logger: createLogger({ service: 'sim-test', level: 'silent' }),
    callbackUrl: 'http://platform.test/callbacks/payment',
    secret: SECRET,
    timeoutMs: 10,
    nowMs: () => NOW,
    fetch: (_url, init) => {
      sent.push({ body: init?.body as string, headers: init?.headers as Record<string, string> });
      return Promise.resolve(new Response('{}', { status: 200 }));
    },
  });
  return { sim, sent };
}

describe('payment gateway simulator', () => {
  let apps: { app: Express }[] = [];
  afterEach(async () => {
    for (const s of apps) await closeInjected(s.app);
    apps = [];
  });

  it('sends one signed callback per payment, and pays an order once', async () => {
    const { sim, sent } = setup();
    apps.push(sim);
    const pay = () =>
      inject(sim.app, {
        method: 'POST',
        url: '/checkout/o1/pay',
        payload: { amountPaise: 50_000 },
      });
    expect((await pay()).json()).toMatchObject({ orderId: 'o1', status: 'SUCCESS' });
    await pay();
    await new Promise((r) => setTimeout(r, 10));
    expect(sent).toHaveLength(1);
    const clock = new ManualClock(NOW);
    expect(() =>
      verifyWebhook(SECRET, Buffer.from(sent[0]!.body), sent[0]!.headers, clock),
    ).not.toThrow();
    expect(JSON.parse(sent[0]!.body)).toMatchObject({
      orderId: 'o1',
      status: 'SUCCESS',
      amountPaise: 50_000,
    });
    expect((await inject(sim.app, { url: '/orders/o1' })).json()).toMatchObject({
      status: 'SUCCESS',
    });
    expect((await inject(sim.app, { url: '/orders/nope' })).statusCode).toBe(404);
  });

  it('times out, holds and duplicates callbacks until released', async () => {
    const { sim, sent } = setup();
    apps.push(sim);
    await inject(sim.app, {
      method: 'PUT',
      url: '/control/faults',
      payload: { timeout: true, duplicateCallbacks: 1, repeatCallbacks: 1 },
    });
    const res = await inject(sim.app, {
      method: 'POST',
      url: '/checkout/o2/pay',
      payload: { amountPaise: 100 },
    });
    expect(res.statusCode).toBe(504);
    expect(sent).toHaveLength(0);
    expect((await inject(sim.app, { url: '/control/state' })).json()).toMatchObject({ held: 4 });

    const first = await inject(sim.app, {
      method: 'POST',
      url: '/control/release',
      payload: { count: 2 },
    });
    expect(first.json()).toEqual({ released: 2, held: 2 });
    await sim.release();
    const ids = sent.map((s) => (JSON.parse(s.body) as { gatewayEventId: string }).gatewayEventId);
    // Two distinct reports, each sent twice with the same id.
    expect(ids).toHaveLength(4);
    expect(new Set(ids).size).toBe(2);

    await inject(sim.app, { method: 'POST', url: '/control/reset' });
    expect((await inject(sim.app, { url: '/control/state' })).json()).toMatchObject({
      orders: 0,
      held: 0,
      delivered: 0,
    });
  });

  it('fails payments and query timeouts on request, and confirms a refund once', async () => {
    const { sim } = setup();
    apps.push(sim);
    await inject(sim.app, {
      method: 'PUT',
      url: '/control/faults',
      payload: { outcome: 'FAILED', statusQueryTimeout: true },
    });
    expect(
      (
        await inject(sim.app, {
          method: 'POST',
          url: '/checkout/o3/pay',
          payload: { amountPaise: 1 },
        })
      ).json(),
    ).toMatchObject({
      status: 'FAILED',
    });
    expect((await inject(sim.app, { url: '/orders/o3' })).statusCode).toBe(504);
    const refund = () =>
      inject(sim.app, {
        method: 'POST',
        url: '/refunds',
        payload: { refundId: 'r1', orderId: 'o3', amountPaise: 1 },
      });
    expect((await refund()).json()).toEqual({ status: 'CONFIRMED', gatewayRefundId: 'rf_r1' });
    await refund();
    expect(
      (await inject(sim.app, { url: '/control/state' })).json<{ refunds: unknown[] }>().refunds,
    ).toHaveLength(1);
  });
});
