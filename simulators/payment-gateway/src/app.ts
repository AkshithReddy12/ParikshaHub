import { randomUUID } from 'node:crypto';
import { createHttpApp, HttpError, jsonBody, signWebhook, verifyCheckout } from '@ph/platform';
import express, { type Express } from 'express';
import type { Logger } from 'pino';
import { z } from 'zod';

/**
 * A payment gateway stand-in with fault switches (SRS 6.15): it takes payments on a checkout page, sends signed
 * callbacks, answers status queries and refunds. State is in memory: a restart forgets orders, like a gateway
 * sandbox reset.
 */
export const faultsSchema = z.object({
  /** The candidate's payment goes through but the checkout answer times out (504), and no callback is sent yet. */
  timeout: z.boolean().default(false),
  /** Status queries hang, then answer 504 (the caller usually gives up first). */
  statusQueryTimeout: z.boolean().default(false),
  /** Callbacks are held until POST /control/release (to deliver them late, after moving the platform clock). */
  holdCallbacks: z.boolean().default(false),
  /** Extra callbacks per payment, each with a new gateway event id (distinct reports of the same outcome). */
  duplicateCallbacks: z.number().int().min(0).max(10).default(0),
  /** Times each callback is re-sent with the same gateway event id (network retries). */
  repeatCallbacks: z.number().int().min(0).max(10).default(0),
  /** Outcome of the next payments. */
  outcome: z.enum(['SUCCESS', 'FAILED']).default('SUCCESS'),
  /** A gateway bug: take this amount instead of the signed one (null: take the signed amount). */
  chargeAmountPaise: z.number().int().min(1).nullable().default(null),
  /** Refunds are accepted as PENDING and confirmed only once this is switched off again. */
  refundPending: z.boolean().default(false),
});
export type Faults = z.output<typeof faultsSchema>;

interface Order {
  orderId: string;
  amountPaise: number;
  status: 'SUCCESS' | 'FAILED';
  gatewayRef: string;
}

interface Callback {
  gatewayEventId: string;
  orderId: string;
  gatewayRef: string;
  status: 'SUCCESS' | 'FAILED';
  amountPaise: number;
}

export interface SimulatorOptions {
  readonly logger: Logger;
  /** Where callbacks go: the platform's /api/v1/callbacks/payment. */
  readonly callbackUrl: string;
  readonly secret: string;
  /** How long a "timed out" request hangs before answering 504. */
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
  /** Wall clock in ms, for signature timestamps. */
  readonly nowMs?: () => number;
  /**
   * Where a browser goes back to after paying, like a real gateway's return URL: the page links to
   * `{returnUrl}?orderId=…`. Without it the pay step answers JSON only.
   */
  readonly returnUrl?: string;
}

export interface Simulator {
  readonly app: Express;
  /** Sends every held callback now; resolves when they were delivered. */
  release(count?: number): Promise<number>;
}

const payBody = z.object({ amountPaise: z.coerce.number().int().min(1), sig: z.string().min(1) });

interface Refund {
  refundId: string;
  orderId: string;
  amountPaise: number;
  status: 'CONFIRMED' | 'PENDING';
}

const escapeHtml = (text: string): string =>
  text.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

export function buildSimulator(options: SimulatorOptions): Simulator {
  const { logger } = options;
  const send = options.fetch ?? fetch;
  // eslint-disable-next-line no-restricted-syntax -- a gateway's signature timestamps are wall-clock time
  const nowMs = options.nowMs ?? (() => Date.now());
  const timeoutMs = options.timeoutMs ?? 30_000;
  let faults: Faults = faultsSchema.parse({});
  const orders = new Map<string, Order>();
  const refunds = new Map<string, Refund>();
  /** The amount comes from the payment service, signed into the checkout link: the browser cannot change it. */
  const checkSignedAmount = (orderId: string, amountPaise: number, sig: string) => {
    if (!verifyCheckout(options.secret, orderId, amountPaise, sig)) {
      throw new HttpError(400, 'AMOUNT_TAMPERED', 'The checkout link does not match this order');
    }
  };
  const refundView = (r: Refund) => ({ status: r.status, gatewayRefundId: `rf_${r.refundId}` });
  const settle = (r: Refund) => {
    if (r.status === 'PENDING' && !faults.refundPending) r.status = 'CONFIRMED';
    return r;
  };
  let held: Callback[] = [];
  let delivered = 0;

  const deliver = async (callback: Callback): Promise<void> => {
    const body = JSON.stringify(callback);
    try {
      const res = await send(options.callbackUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...signWebhook(options.secret, body, nowMs()),
        },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      delivered += 1;
      logger.info(
        { orderId: callback.orderId, gatewayEventId: callback.gatewayEventId, status: res.status },
        'callback delivered',
      );
    } catch (err) {
      logger.warn({ err, orderId: callback.orderId }, 'callback delivery failed');
    }
  };

  const release = async (count?: number): Promise<number> => {
    const batch = held.slice(0, count ?? held.length);
    held = held.slice(batch.length);
    for (const c of batch) await deliver(c);
    return batch.length;
  };

  const hang = () => new Promise((resolve) => setTimeout(resolve, timeoutMs));

  const pay = (orderId: string, amountPaise: number): Order => {
    const existing = orders.get(orderId);
    // The order id is the idempotency key: paying the same order twice is one payment.
    if (existing) return existing;
    const order: Order = {
      orderId,
      amountPaise: faults.chargeAmountPaise ?? amountPaise,
      status: faults.outcome,
      gatewayRef: `gw_${randomUUID()}`,
    };
    orders.set(orderId, order);
    const base = {
      orderId,
      gatewayRef: order.gatewayRef,
      status: order.status,
      amountPaise: order.amountPaise,
    };
    const callbacks: Callback[] = [];
    for (let i = 0; i <= faults.duplicateCallbacks; i += 1) {
      const callback = { ...base, gatewayEventId: `gev_${randomUUID()}` };
      for (let r = 0; r <= faults.repeatCallbacks; r += 1) callbacks.push(callback);
    }
    if (faults.holdCallbacks || faults.timeout) held.push(...callbacks);
    else void Promise.all(callbacks.map(deliver));
    return order;
  };

  const app = createHttpApp({ logger }, (a) => {
    // ---------------------------------------------------------- What the candidate's browser sees
    a.get('/checkout/:orderId', (req, res) => {
      const amount = Number(req.query.amountPaise ?? 0);
      const sig = typeof req.query.sig === 'string' ? req.query.sig : '';
      checkSignedAmount(String(req.params.orderId), amount, sig);
      res
        .type('html')
        .send(
          `<!doctype html><meta charset="utf-8"><title>Payment gateway (simulator)</title>` +
            `<h1>Pay ₹${(amount / 100).toFixed(2)}</h1><p>Order ${req.params.orderId}</p>` +
            `<form method="post" action="/checkout/${encodeURIComponent(req.params.orderId)}/pay">` +
            `<input type="hidden" name="amountPaise" value="${amount}">` +
            `<input type="hidden" name="sig" value="${encodeURIComponent(sig)}"><button>Pay</button></form>`,
        );
    });
    a.post(
      '/checkout/:orderId/pay',
      express.urlencoded({ extended: false }),
      ...jsonBody,
      async (req, res) => {
        const { amountPaise, sig } = payBody.parse(req.body);
        const orderId = String(req.params.orderId);
        checkSignedAmount(orderId, amountPaise, sig);
        const order = pay(orderId, amountPaise);
        if (faults.timeout) {
          await hang();
          res.status(504).json({ error: 'gateway timeout' });
          return;
        }
        // A browser's form post gets a page with a link back to the platform; API clients get JSON.
        if (options.returnUrl && req.accepts(['json', 'html']) === 'html') {
          const back = new URL(options.returnUrl);
          back.searchParams.set('orderId', order.orderId);
          res
            .type('html')
            .send(
              `<!doctype html><meta charset="utf-8"><title>Payment gateway (simulator)</title>` +
                `<h1>Payment received</h1><p>Order ${escapeHtml(order.orderId)}: ${escapeHtml(order.status)}</p>` +
                `<p><a href="${escapeHtml(back.toString())}">Return to ParikshaHub</a></p>`,
            );
          return;
        }
        res.json({ orderId: order.orderId, status: order.status });
      },
    );

    // ---------------------------------------------------------- Server-to-server API
    a.get('/orders/:orderId', async (req, res) => {
      if (faults.statusQueryTimeout) {
        await hang();
        res.status(504).json({ error: 'gateway timeout' });
        return;
      }
      const order = orders.get(String(req.params.orderId));
      if (!order) {
        res.status(404).json({ status: 'NOT_FOUND' });
        return;
      }
      res.json({
        status: order.status,
        gatewayRef: order.gatewayRef,
        amountPaise: order.amountPaise,
      });
    });
    a.post('/refunds', ...jsonBody, (req, res) => {
      const body = z
        .object({
          refundId: z.string().min(1),
          orderId: z.string().min(1),
          amountPaise: z.number().int().min(1),
        })
        .parse(req.body);
      // Idempotent by refund id: the same refund sent again is the same refund.
      const existing = refunds.get(body.refundId);
      const r = existing ?? { ...body, status: faults.refundPending ? 'PENDING' : 'CONFIRMED' };
      if (!existing) refunds.set(body.refundId, r);
      res.json(refundView(settle(r)));
    });
    a.get('/refunds/:refundId', (req, res) => {
      const r = refunds.get(String(req.params.refundId));
      if (!r) {
        res.status(404).json({ status: 'NOT_FOUND' });
        return;
      }
      res.json(refundView(settle(r)));
    });

    // ---------------------------------------------------------- Control API (behind the platform's test control)
    a.put('/control/faults', ...jsonBody, (req, res) => {
      faults = faultsSchema.parse({ ...faults, ...(req.body as object) });
      logger.info({ faults }, 'faults set');
      res.json(faults);
    });
    a.post('/control/release', ...jsonBody, async (req, res) => {
      const { count } = z
        .object({ count: z.number().int().min(1).optional() })
        .parse(req.body ?? {});
      res.json({ released: await release(count), held: held.length });
    });
    a.post('/control/reset', (_req, res) => {
      faults = faultsSchema.parse({});
      orders.clear();
      refunds.clear();
      held = [];
      delivered = 0;
      res.json({ reset: true });
    });
    a.get('/control/state', (_req, res) => {
      res.json({
        faults,
        orders: orders.size,
        held: held.length,
        delivered,
        refunds: [...refunds.values()],
      });
    });
  });

  return { app, release };
}
