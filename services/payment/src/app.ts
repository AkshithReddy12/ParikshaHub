import { randomUUID } from 'node:crypto';
import {
  HttpError,
  createHttpApp,
  idempotent,
  notFound,
  requireIdempotencyKey,
  requireIdentity,
  signCheckout,
  systemClock,
  verifyWebhook,
  type Clock,
  type HealthRegistry,
  type Identity,
} from '@ph/platform';
import { NonRetryableError, type Handler, type Outbox, type Scheduler } from '@ph/platform/events';
import { and, asc, eq, inArray } from 'drizzle-orm';
import express, { type Express, type Request } from 'express';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { PaymentGatewayClient } from './gateway-client.js';
import { QUEUES, refundJobKey, type Ledger, type PaymentDb } from './ledger.js';
import { feeObligation, paymentOrder, refund } from './schema.js';

export interface PaymentSettings {
  readonly examFeePaise: number;
  /** Categories whose fee-waiver claim is accepted (A-08). */
  readonly waiverCategories: readonly string[];
  readonly orderTtlMs: number;
  /** First status query for an order still pending after this long (FR-PAY-008). */
  readonly statusCheckAfterMs: number;
  /** Where the candidate is sent to pay. */
  readonly gatewayPublicUrl: string;
}

export interface PaymentDeps {
  readonly db: PaymentDb;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly identitySecret: string;
  readonly callbackSecret: string;
  readonly outbox: Outbox;
  readonly scheduler: Scheduler;
  readonly ledger: Ledger;
  readonly settings: PaymentSettings;
  readonly health?: HealthRegistry;
  readonly onCommitted?: () => void;
}

const candidateOf = (req: Request): string => {
  const identity = req.identity as Identity;
  if (!identity.candidateId) throw new HttpError(403, 'FORBIDDEN', 'Only candidates have fees');
  return identity.candidateId;
};

const callbackBody = z.object({
  gatewayEventId: z.string().min(1).max(200),
  orderId: z.uuid(),
  gatewayRef: z.string().max(200).optional(),
  status: z.enum(['SUCCESS', 'FAILED']),
  // Required: the charge is decided on what the gateway took, not on what the order asked for.
  amountPaise: z.number().int().min(0),
});

type OrderRow = typeof paymentOrder.$inferSelect;

const orderView = (order: OrderRow, settings: PaymentSettings, checkoutSecret: string) => ({
  orderId: order.id,
  obligationId: order.obligationId,
  amountPaise: order.amountPaise,
  // PENDING until the gateway confirms either way: a timeout is never reported as an outcome (FR-PAY-007).
  status: order.status,
  // The amount is signed, so editing it in the browser makes the gateway refuse the checkout.
  redirectUrl:
    `${settings.gatewayPublicUrl}/checkout/${order.id}?amountPaise=${order.amountPaise}` +
    `&sig=${signCheckout(checkoutSecret, order.id, order.amountPaise)}`,
  expiresAt: order.expiresAt.toISOString(),
});

export function buildPayment(deps: PaymentDeps): Express {
  const { db, clock, settings } = deps;
  const candidate = requireIdentity(deps.identitySecret, ['CANDIDATE']);

  return createHttpApp(
    { logger: deps.logger, ...(deps.health ? { health: deps.health } : {}) },
    (app) => {
      app.get('/me/fees', candidate, async (req, res) => {
        const candidateId = candidateOf(req);
        const fees = await db
          .select()
          .from(feeObligation)
          .where(eq(feeObligation.candidateId, candidateId))
          .orderBy(asc(feeObligation.kind));
        const open = fees.length
          ? await db
              .select({ id: paymentOrder.id, obligationId: paymentOrder.obligationId })
              .from(paymentOrder)
              .where(
                and(
                  inArray(
                    paymentOrder.obligationId,
                    fees.map((f) => f.id),
                  ),
                  inArray(paymentOrder.status, ['CREATED', 'PENDING']),
                ),
              )
          : [];
        res.json(
          fees.map((f) => ({
            obligationId: f.id,
            kind: f.kind,
            sourceId: f.sourceId,
            amountPaise: f.amountPaise,
            status: f.status,
            openOrderId: open.find((o) => o.obligationId === f.id)?.id ?? null,
          })),
        );
      });

      app.post('/me/fees/:obligationId/orders', candidate, async (req, res) => {
        const candidateId = candidateOf(req);
        const key = requireIdempotencyKey(req.get('idempotency-key'));
        const obligationId = z.uuid().safeParse(req.params.obligationId);
        if (!obligationId.success) throw notFound();
        const result = await db.transaction((tx) =>
          idempotent(
            tx,
            {
              scope: `candidate:${candidateId}`,
              key,
              request: { obligationId: obligationId.data },
              clock,
            },
            async () => {
              const [fee] = await tx
                .select()
                .from(feeObligation)
                .where(
                  and(
                    eq(feeObligation.id, obligationId.data),
                    eq(feeObligation.candidateId, candidateId),
                  ),
                )
                .for('update');
              if (!fee) throw notFound();
              if (fee.status !== 'DUE') {
                throw new HttpError(409, 'NOT_DUE', `This fee is ${fee.status.toLowerCase()}`);
              }
              const [open] = await tx
                .select({ id: paymentOrder.id })
                .from(paymentOrder)
                .where(
                  and(
                    eq(paymentOrder.obligationId, fee.id),
                    inArray(paymentOrder.status, ['CREATED', 'PENDING']),
                  ),
                );
              if (open) {
                // D-10: one open order per fee, until it resolves by status query or expiry.
                throw new HttpError(
                  409,
                  'ORDER_ALREADY_OPEN',
                  'A payment for this fee is still in progress',
                  [{ orderId: open.id }],
                );
              }
              const now = clock.nowMs();
              // Handing out the redirect is the CREATED → PENDING step, so the order starts PENDING.
              const [order] = await tx
                .insert(paymentOrder)
                .values({
                  id: randomUUID(),
                  obligationId: fee.id,
                  amountPaise: fee.amountPaise,
                  status: 'PENDING',
                  createdAt: new Date(now),
                  expiresAt: new Date(now + settings.orderTtlMs),
                })
                .returning();
              await deps.scheduler.schedule(tx, {
                jobType: 'QueryOrderStatus',
                queue: QUEUES.reconcile,
                dedupKey: `reconcile:order:${order!.id}:1`,
                payload: { orderId: order!.id, attempt: 1 },
                dueAt: new Date(now + settings.statusCheckAfterMs),
              });
              return { statusCode: 201, body: orderView(order!, settings, deps.callbackSecret) };
            },
          ),
        );
        res.status(result.statusCode).json(result.body);
      });

      app.get('/me/orders/:orderId', candidate, async (req, res) => {
        const candidateId = candidateOf(req);
        const orderId = z.uuid().safeParse(req.params.orderId);
        if (!orderId.success) throw notFound();
        const [row] = await db
          .select({ order: paymentOrder })
          .from(paymentOrder)
          .innerJoin(feeObligation, eq(feeObligation.id, paymentOrder.obligationId))
          .where(
            and(eq(paymentOrder.id, orderId.data), eq(feeObligation.candidateId, candidateId)),
          );
        if (!row) throw notFound();
        res.json(orderView(row.order, settings, deps.callbackSecret));
      });

      // The gateway's callback: HMAC over the raw body, verified before anything is parsed or stored.
      app.post(
        '/callbacks/payment',
        express.raw({ type: '*/*', limit: '64kb' }),
        async (req, res) => {
          const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
          if (!verifyWebhook(deps.callbackSecret, raw, req.headers, systemClock)) {
            deps.logger.warn(
              { bytes: raw.length },
              'payment callback with a bad signature refused',
            );
            throw new HttpError(401, 'BAD_SIGNATURE', 'Signature check failed');
          }
          const body = callbackBody.parse(JSON.parse(raw.toString('utf8')));
          const outcome = await deps.ledger.apply({ ...body, kind: 'CALLBACK', raw: body });
          deps.onCommitted?.();
          // 200 for duplicates and late callbacks too: the gateway must stop retrying them.
          res.json({ received: true, outcome });
        },
      );
    },
  );
}

// ------------------------------------------------------------------ Event and job handlers

const submitted = z.object({
  applicationId: z.uuid(),
  candidateId: z.uuid(),
  category: z.string(),
  feeWaiverClaimed: z.boolean(),
});

/** ApplicationSubmitted → the exam fee: ₹500 due, or waived for an accepted claim (FR-PAY-001). */
export const createObligation =
  (deps: Pick<PaymentDeps, 'outbox' | 'settings'>): Handler =>
  async (envelope, { tx }) => {
    const parsed = submitted.safeParse(envelope.payload);
    if (!parsed.success)
      throw new NonRetryableError(`bad ApplicationSubmitted: ${parsed.error.message}`);
    const a = parsed.data;
    const waived = a.feeWaiverClaimed && deps.settings.waiverCategories.includes(a.category);
    const id = randomUUID();
    const [created] = await tx
      .insert(feeObligation)
      .values({
        id,
        kind: 'EXAM_FEE',
        sourceId: a.applicationId,
        candidateId: a.candidateId,
        amountPaise: deps.settings.examFeePaise,
        status: waived ? 'WAIVED' : 'DUE',
        version: waived ? 2 : 1,
      })
      .onConflictDoNothing()
      .returning();
    if (!created) return;
    await deps.outbox.add(tx, {
      type: 'FeeObligationCreated',
      schemaVersion: '1.0',
      aggregate: { type: 'FeeObligation', id, version: 1 },
      payload: {
        obligationId: id,
        kind: 'EXAM_FEE',
        sourceId: a.applicationId,
        candidateId: a.candidateId,
        amountPaise: deps.settings.examFeePaise,
      },
    });
    if (waived) {
      await deps.outbox.add(tx, {
        type: 'FeeWaived',
        schemaVersion: '1.0',
        aggregate: { type: 'FeeObligation', id, version: 2 },
        payload: { obligationId: id, sourceId: a.applicationId, candidateId: a.candidateId },
      });
    }
  };

const queryJob = z.object({
  orderId: z.uuid(),
  attempt: z.union([z.number().int().min(1), z.literal('late')]),
});
const MAX_BACKOFF_MS = 30 * 60_000;
/** After expiry, keep asking a gateway that has not decided (or does not answer) for this long, then give up. */
export const EXPIRY_GRACE_MS = 2 * 60 * 60_000;
/** Hard cap on status queries for one order, whatever the clock does. */
export const MAX_QUERY_ATTEMPTS = 12;

/**
 * QueryOrderStatus: asks the gateway about an order (FR-PAY-008). Success or failure goes through the same ledger
 * as callbacks. Still pending, or no answer → ask again with capped back-off. Not found after expiry → FAILED
 * (EXPIRED). Still undecided after expiry + grace, or after MAX_QUERY_ATTEMPTS → FAILED (NO_ANSWER), with an alert;
 * a late success still counts (D-13), and the ledger schedules one more `late` query for it.
 */
export const queryOrderStatus =
  (deps: {
    db: PaymentDb;
    clock: Clock;
    ledger: Ledger;
    gateway: PaymentGatewayClient;
    scheduler: Scheduler;
    logger: Logger;
    statusCheckAfterMs: number;
  }): Handler =>
  async (envelope, { tx }) => {
    const job = queryJob.parse(envelope.payload);
    const [order] = await deps.db
      .select()
      .from(paymentOrder)
      .where(eq(paymentOrder.id, job.orderId));
    if (
      !order ||
      order.status === 'SUCCESS' ||
      (order.status === 'FAILED' && job.attempt !== 'late')
    ) {
      deps.logger.info(
        { orderId: job.orderId, status: order?.status, attempt: job.attempt },
        'status check not needed: order already resolved',
      );
      return;
    }

    let answer: Awaited<ReturnType<PaymentGatewayClient['orderStatus']>> | undefined;
    try {
      answer = await deps.gateway.orderStatus(order.id);
    } catch (err) {
      deps.logger.warn({ err, orderId: order.id }, 'gateway status query failed; will ask again');
    }
    if (answer?.status === 'SUCCESS' || answer?.status === 'FAILED') {
      await deps.ledger.apply({
        gatewayEventId: `query:${order.id}:${answer.status}`,
        orderId: order.id,
        kind: 'STATUS_QUERY',
        status: answer.status,
        gatewayRef: answer.gatewayRef,
        amountPaise: answer.amountPaise,
        raw: answer,
      });
      return;
    }
    if (job.attempt === 'late') return;
    const now = deps.clock.nowMs();
    const expiresAt = order.expiresAt.getTime();
    const giveUp = (reason: 'EXPIRED' | 'NO_ANSWER', raw: object) =>
      deps.ledger.apply({
        gatewayEventId: `query:${order.id}:${reason}`,
        orderId: order.id,
        kind: 'STATUS_QUERY',
        status: 'FAILED',
        failureReason: reason,
        raw,
      });
    if (answer?.status === 'NOT_FOUND' && now >= expiresAt) {
      // Expired and the gateway never saw it: the candidate never paid (FR-PAY-004).
      await giveUp('EXPIRED', { reason: 'expired, not found at gateway' });
      return;
    }
    const next = job.attempt + 1;
    if (now >= expiresAt + EXPIRY_GRACE_MS || next > MAX_QUERY_ATTEMPTS) {
      deps.logger.error(
        { orderId: order.id, attempts: job.attempt, lastAnswer: answer?.status ?? 'none' },
        'ALERT: gateway never decided this order; marked FAILED, a late success will still count',
      );
      await giveUp('NO_ANSWER', {
        reason: 'no decision from the gateway',
        lastAnswer: answer ?? null,
      });
      return;
    }
    const backoff = Math.min(deps.statusCheckAfterMs * 2 ** (job.attempt - 1), MAX_BACKOFF_MS);
    // Before expiry, ask again by expiry at the latest; after it, keep the back-off (never a tight loop).
    const dueAt = now < expiresAt ? Math.min(now + backoff, expiresAt) : now + backoff;
    await deps.scheduler.schedule(tx, {
      jobType: 'QueryOrderStatus',
      queue: QUEUES.reconcile,
      dedupKey: `reconcile:order:${order.id}:${next}`,
      payload: { orderId: order.id, attempt: next },
      dueAt: new Date(dueAt),
    });
  };

/**
 * Delay before each further refund attempt, on the platform clock: about 71 hours in all (I-2). After the last one
 * the refund stays FAILED_RETRYABLE / SENT and an alert is logged for finance to follow up.
 */
export const REFUND_LADDER_MS = [
  60_000,
  5 * 60_000,
  15 * 60_000,
  60 * 60_000,
  2 * 60 * 60_000,
  4 * 60 * 60_000,
  8 * 60 * 60_000,
  12 * 60 * 60_000,
  12 * 60 * 60_000,
  12 * 60 * 60_000,
  12 * 60 * 60_000,
  8 * 60 * 60_000,
] as const;

const refundJob = z.object({
  refundId: z.uuid(),
  attempt: z.number().int().min(1).default(1),
});

/**
 * SendRefund / QueryRefundStatus (queue refund.reconcile): sends the refund (idempotent by refund id at the gateway)
 * or asks about one the gateway accepted as PENDING, and records the confirmation once. Every next step is a
 * scheduled job on the platform clock, never a broker retry, so a slow gateway cannot dead-letter a refund.
 */
export const reconcileRefund =
  (deps: {
    db: PaymentDb;
    clock: Clock;
    ledger: Ledger;
    gateway: PaymentGatewayClient;
    scheduler: Scheduler;
    logger: Logger;
  }): Handler =>
  async (envelope, { tx }) => {
    const { refundId, attempt } = refundJob.parse(envelope.payload);
    const [r] = await deps.db.select().from(refund).where(eq(refund.id, refundId));
    if (!r || r.status === 'CONFIRMED') return;
    let answer:
      { status: 'CONFIRMED' | 'PENDING' | 'NOT_FOUND'; gatewayRefundId?: string } | undefined;
    try {
      answer =
        envelope.type === 'QueryRefundStatus'
          ? await deps.gateway.refundStatus(r.id)
          : await deps.gateway.refund(r.id, r.orderId, r.amountPaise);
    } catch (err) {
      deps.logger.warn(
        { err, refundId: r.id, attempt },
        'gateway refund call failed; will try again',
      );
    }
    if (answer?.status === 'CONFIRMED' && answer.gatewayRefundId) {
      await deps.ledger.confirmRefund(r.id, answer.gatewayRefundId);
      deps.logger.info(
        { refundId: r.id, orderId: r.orderId, sourceType: r.sourceType },
        'refund confirmed',
      );
      return;
    }
    await tx
      .update(refund)
      .set({
        status: answer?.status === 'PENDING' ? 'SENT' : 'FAILED_RETRYABLE',
        attempts: r.attempts + 1,
      })
      .where(eq(refund.id, r.id));
    const delay = REFUND_LADDER_MS[attempt - 1];
    if (delay === undefined) {
      deps.logger.error(
        {
          refundId: r.id,
          orderId: r.orderId,
          attempts: attempt,
          lastAnswer: answer?.status ?? 'none',
        },
        'ALERT: refund still not confirmed after the retry ladder (~72 h); needs a person',
      );
      return;
    }
    // Accepted but pending → ask about it; failed or unknown at the gateway → send it again (same refund id).
    await deps.scheduler.schedule(tx, {
      jobType: answer?.status === 'PENDING' ? 'QueryRefundStatus' : 'SendRefund',
      queue: QUEUES.refunds,
      dedupKey: refundJobKey(r.id, attempt + 1),
      payload: { refundId: r.id, attempt: attempt + 1 },
      dueAt: new Date(deps.clock.nowMs() + delay),
    });
  };
