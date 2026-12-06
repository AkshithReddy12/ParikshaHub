import { createLogger, ManualClock, signCheckout, verifyWebhook } from '@ph/platform';
import { closeInjected, inject } from '@ph/platform/testing';
import type { Express } from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { buildSimulator } from './app.js';

const SECRET = 'sim-secret';
const NOW = Date.parse('2026-12-05T10:00:00Z');
const signed = (orderId: string, amountPaise: number) => ({
  amountPaise,
  sig: signCheckout(SECRET, orderId, amountPaise),
});

function setup(extra: { returnUrl?: string } = {}) {
  const sent: { body: string; headers: Record<string, string> }[] = [];
  const sim = buildSimulator({
    ...extra,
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
        payload: signed('o1', 50_000),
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
      payload: signed('o2', 100),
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
          payload: signed('o3', 1),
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

  it('refuses a checkout whose amount was edited, and can be told to take a wrong amount', async () => {
    const { sim, sent } = setup();
    apps.push(sim);
    const good = signed('o4', 50_000);
    const page = await inject(sim.app, { url: `/checkout/o4?amountPaise=100&sig=${good.sig}` });
    expect(page.statusCode).toBe(400);
    expect(page.json()).toMatchObject({ error: { code: 'AMOUNT_TAMPERED' } });
    const tampered = await inject(sim.app, {
      method: 'POST',
      url: '/checkout/o4/pay',
      payload: { amountPaise: 100, sig: good.sig },
    });
    expect(tampered.statusCode).toBe(400);
    expect((await inject(sim.app, { url: '/control/state' })).json()).toMatchObject({ orders: 0 });
    expect(
      (await inject(sim.app, { url: `/checkout/o4?amountPaise=50000&sig=${good.sig}` })).statusCode,
    ).toBe(200);

    // The fault: a gateway that takes another amount than the signed one.
    await inject(sim.app, {
      method: 'PUT',
      url: '/control/faults',
      payload: { chargeAmountPaise: 100 },
    });
    await inject(sim.app, { method: 'POST', url: '/checkout/o4/pay', payload: good });
    await new Promise((r) => setTimeout(r, 10));
    expect(JSON.parse(sent[0]!.body)).toMatchObject({ orderId: 'o4', amountPaise: 100 });
  });

  it('sends a browser back to the platform after paying, and still answers API clients in JSON', async () => {
    const { sim } = setup({ returnUrl: 'http://web.test/me/fees' });
    apps.push(sim);
    const good = signed('o<5>', 50_000);
    // The checkout form, as a browser posts it.
    const page = await inject(sim.app, {
      method: 'POST',
      url: `/checkout/${encodeURIComponent('o<5>')}/pay`,
      headers: {
        accept: 'text/html,application/xhtml+xml',
        'content-type': 'application/x-www-form-urlencoded',
      },
      rawBody: `amountPaise=50000&sig=${encodeURIComponent(good.sig)}`,
    });
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toMatch(/html/);
    expect(page.body).toContain('href="http://web.test/me/fees?orderId=o%3C5%3E"');
    expect(page.body).not.toContain('<5>');
    const good6 = signed('o6', 50_000);
    const api = await inject(sim.app, { method: 'POST', url: '/checkout/o6/pay', payload: good6 });
    expect(api.json()).toMatchObject({ orderId: 'o6' });
  });

  it('keeps a refund PENDING while asked to, then confirms it on the next status query', async () => {
    const { sim } = setup();
    apps.push(sim);
    await inject(sim.app, {
      method: 'PUT',
      url: '/control/faults',
      payload: { refundPending: true },
    });
    const body = { refundId: 'r9', orderId: 'o9', amountPaise: 5 };
    expect(
      (await inject(sim.app, { method: 'POST', url: '/refunds', payload: body })).json(),
    ).toEqual({
      status: 'PENDING',
      gatewayRefundId: 'rf_r9',
    });
    expect((await inject(sim.app, { url: '/refunds/r9' })).json()).toMatchObject({
      status: 'PENDING',
    });
    await inject(sim.app, {
      method: 'PUT',
      url: '/control/faults',
      payload: { refundPending: false },
    });
    expect((await inject(sim.app, { url: '/refunds/r9' })).json()).toMatchObject({
      status: 'CONFIRMED',
    });
    expect((await inject(sim.app, { url: '/refunds/nope' })).statusCode).toBe(404);
  });
});
