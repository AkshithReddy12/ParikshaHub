import { randomUUID } from 'node:crypto';
import type { Clock } from '@ph/platform';
import type { Outbox, Scheduler, Tx } from '@ph/platform/events';
import { and, eq, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Logger } from 'pino';
import {
  feeObligation,
  gatewayEvent,
  ledgerEntry,
  paymentOrder,
  refund,
  type tables,
} from './schema.js';

export type PaymentDb = NodePgDatabase<typeof tables>;

export const QUEUES = {
  reconcile: 'payment.reconcile',
  refunds: 'refund.reconcile',
} as const;

export const refundJobKey = (refundId: string, attempt: number) => `refund:${refundId}:${attempt}`;

/** A gateway report: a signed callback, or the answer to a status query. */
export interface GatewayReport {
  readonly gatewayEventId: string;
  readonly orderId: string;
  readonly kind: 'CALLBACK' | 'STATUS_QUERY';
  readonly status: 'SUCCESS' | 'FAILED';
  readonly gatewayRef?: string | undefined;
  /** What the gateway took; required on a SUCCESS report. */
  readonly amountPaise?: number | undefined;
  /** For a FAILED report this service makes itself: EXPIRED or NO_ANSWER. */
  readonly failureReason?: 'EXPIRED' | 'NO_ANSWER' | undefined;
  readonly raw: unknown;
}

export type Outcome =
  | 'CHARGED'
  | 'DUPLICATE_CHARGE'
  | 'FAILED'
  | 'NO_CHANGE'
  | 'ALREADY_PROCESSED'
  | 'UNKNOWN_ORDER'
  | 'AMOUNT_MISMATCH';

export interface LedgerOptions {
  readonly db: PaymentDb;
  readonly clock: Clock;
  readonly outbox: Outbox;
  readonly scheduler: Scheduler;
  readonly logger: Logger;
  /** After a failure, query once more this long later to catch a late success (FR-PAY-008). */
  readonly lateCheckAfterMs: number;
}

/**
 * The payment state machine (SRS FR-PAY-004..009, data-model.md §4 "Resolving an order"). Every report runs in one
 * transaction that first locks the obligation (`FOR UPDATE`), so concurrent callbacks for the same fee are decided
 * one after the other; the unique indexes are the backstop.
 */
export class Ledger {
  constructor(private readonly o: LedgerOptions) {}

  async apply(report: GatewayReport): Promise<Outcome> {
    const { db, clock, logger } = this.o;
    const outcome = await db.transaction(async (tx) => {
      const now = clock.now();
      const [found] = await tx
        .select()
        .from(paymentOrder)
        .where(eq(paymentOrder.id, report.orderId));
      const record = (result: Outcome) =>
        tx
          .insert(gatewayEvent)
          .values({
            gatewayEventId: report.gatewayEventId,
            orderId: found ? report.orderId : null,
            kind: report.kind,
            reportedStatus: report.status,
            raw: report.raw,
            signatureOk: true,
            outcome: result,
            receivedAt: now,
            processedAt: now,
          })
          .onConflictDoNothing()
          .returning({ id: gatewayEvent.gatewayEventId });
      if (!found) {
        return (await record('UNKNOWN_ORDER')).length ? 'UNKNOWN_ORDER' : 'ALREADY_PROCESSED';
      }

      // Lock the fee first: every report about any order of this fee waits here for the previous one.
      await tx.execute(
        sql`SELECT 1 FROM fee_obligation WHERE id = ${found.obligationId} FOR UPDATE`,
      );
      const [order] = await tx
        .select()
        .from(paymentOrder)
        .where(eq(paymentOrder.id, report.orderId));
      const [obligation] = await tx
        .select()
        .from(feeObligation)
        .where(eq(feeObligation.id, found.obligationId));
      if (!order || !obligation) throw new Error('order or obligation vanished');

      const result = this.#decide(order, obligation, report);
      // Stored with its outcome; a conflict means this gateway event was already processed (INV 1).
      if ((await record(result)).length === 0) return 'ALREADY_PROCESSED';

      if (result === 'AMOUNT_MISMATCH') {
        // The gateway took a different amount than the order asked for (a tampered checkout, or a gateway fault).
        // The order fails for good, so the candidate can pay again; what was taken is recorded and refunded once.
        const taken = report.amountPaise!;
        await this.#setOrder(tx, order, 'FAILED', report, now, 'AMOUNT_MISMATCH');
        await tx.insert(ledgerEntry).values({
          id: randomUUID(),
          obligationId: obligation.id,
          orderId: order.id,
          kind: 'MISMATCHED_CHARGE',
          amountPaise: taken,
          at: now,
        });
        await this.o.outbox.add(tx, {
          type: 'PaymentAmountMismatch',
          schemaVersion: '1.0',
          aggregate: { type: 'PaymentOrder', id: order.id, version: order.version + 1 },
          payload: {
            obligationId: obligation.id,
            orderId: order.id,
            expectedPaise: order.amountPaise,
            takenPaise: taken,
            via: report.kind,
          },
        });
        await this.#requestRefund(tx, 'AMOUNT_MISMATCH', order.id, taken, now);
      } else if (result === 'FAILED') {
        await this.#setOrder(
          tx,
          order,
          'FAILED',
          report,
          now,
          report.failureReason ?? 'GATEWAY_FAILED',
        );
        // A late success is still possible: ask once more later (FR-PAY-008).
        await this.o.scheduler.schedule(tx, {
          jobType: 'QueryOrderStatus',
          queue: QUEUES.reconcile,
          dedupKey: `reconcile:order:${order.id}:late`,
          payload: { orderId: order.id, attempt: 'late' },
          dueAt: new Date(clock.nowMs() + this.o.lateCheckAfterMs),
        });
      } else if (result === 'CHARGED') {
        await this.#setOrder(tx, order, 'SUCCESS', report, now);
        await tx.insert(ledgerEntry).values({
          id: randomUUID(),
          obligationId: obligation.id,
          orderId: order.id,
          kind: 'CHARGE',
          amountPaise: order.amountPaise,
          at: now,
        });
        const version = obligation.version + 1;
        await tx
          .update(feeObligation)
          .set({ status: 'PAID', paidOrderId: order.id, version })
          .where(eq(feeObligation.id, obligation.id));
        await this.o.outbox.add(tx, {
          type: 'FeePaid',
          schemaVersion: '1.0',
          aggregate: { type: 'FeeObligation', id: obligation.id, version },
          payload: {
            obligationId: obligation.id,
            kind: obligation.kind,
            sourceId: obligation.sourceId,
            candidateId: obligation.candidateId,
            orderId: order.id,
            amountPaise: order.amountPaise,
            paidAt: now.toISOString(),
          },
        });
      } else if (result === 'DUPLICATE_CHARGE') {
        // A second order for a settled fee succeeded: count it, refund it exactly once (FR-PAY-006).
        await this.#setOrder(tx, order, 'SUCCESS', report, now);
        await tx.insert(ledgerEntry).values({
          id: randomUUID(),
          obligationId: obligation.id,
          orderId: order.id,
          kind: 'DUPLICATE_CHARGE',
          amountPaise: order.amountPaise,
          at: now,
        });
        const version = obligation.version + 1;
        await tx.update(feeObligation).set({ version }).where(eq(feeObligation.id, obligation.id));
        await this.o.outbox.add(tx, {
          type: 'DuplicateChargeDetected',
          schemaVersion: '1.0',
          aggregate: { type: 'FeeObligation', id: obligation.id, version },
          payload: {
            obligationId: obligation.id,
            orderId: order.id,
            amountPaise: order.amountPaise,
          },
        });
        await this.#requestRefund(tx, 'DUPLICATE_ORDER', order.id, order.amountPaise, now);
      }
      return result;
    });
    const level =
      outcome === 'AMOUNT_MISMATCH'
        ? 'error'
        : outcome === 'CHARGED' || outcome === 'FAILED'
          ? 'info'
          : 'warn';
    logger[level](
      {
        orderId: report.orderId,
        gatewayEventId: report.gatewayEventId,
        via: report.kind,
        reported: report.status,
        outcome,
      },
      outcome === 'NO_CHANGE'
        ? 'late or repeated gateway report: no state change'
        : outcome === 'AMOUNT_MISMATCH'
          ? 'ALERT: gateway took a different amount than the order; order failed, refund requested'
          : 'gateway report processed',
    );
    return outcome;
  }

  #decide(
    order: typeof paymentOrder.$inferSelect,
    obligation: typeof feeObligation.$inferSelect,
    report: GatewayReport,
  ): Outcome {
    if (report.status === 'FAILED') {
      // A failure never undoes a success; only an open order fails.
      return order.status === 'PENDING' || order.status === 'CREATED' ? 'FAILED' : 'NO_CHANGE';
    }
    if (report.amountPaise === undefined) {
      throw new Error(`success report ${report.gatewayEventId} without an amount`);
    }
    // A mismatched order is closed and its money is already being refunded: nothing more to do.
    if (order.failureReason === 'AMOUNT_MISMATCH') return 'NO_CHANGE';
    if (report.amountPaise !== order.amountPaise) {
      // After a counted success, a contradicting report is logged, never charged a second time.
      return order.status === 'SUCCESS' ? 'NO_CHANGE' : 'AMOUNT_MISMATCH';
    }
    if (order.status === 'SUCCESS') return 'NO_CHANGE';
    // PENDING, CREATED or FAILED (a late success, D-13) → SUCCESS.
    return obligation.status === 'DUE' ? 'CHARGED' : 'DUPLICATE_CHARGE';
  }

  async #setOrder(
    tx: Tx,
    order: typeof paymentOrder.$inferSelect,
    status: 'SUCCESS' | 'FAILED',
    report: GatewayReport,
    now: Date,
    failureReason?: string,
  ): Promise<void> {
    const version = order.version + 1;
    await tx
      .update(paymentOrder)
      .set({
        status,
        resolvedAt: now,
        version,
        failureReason: status === 'FAILED' ? (failureReason ?? null) : null,
        ...(report.gatewayRef && status === 'SUCCESS' ? { gatewayRef: report.gatewayRef } : {}),
      })
      .where(and(eq(paymentOrder.id, order.id), eq(paymentOrder.version, order.version)));
    if (report.kind === 'STATUS_QUERY') {
      await this.o.outbox.add(tx, {
        type: 'PaymentReconciled',
        schemaVersion: '1.0',
        aggregate: { type: 'PaymentOrder', id: order.id, version },
        payload: { orderId: order.id, before: order.status, after: status, via: 'STATUS_QUERY' },
      });
    }
  }

  /** A refund row, RefundRequested, and the first SendRefund on the platform clock (refunded exactly once, INV 1). */
  async #requestRefund(
    tx: Tx,
    sourceType: 'DUPLICATE_ORDER' | 'AMOUNT_MISMATCH',
    orderId: string,
    amountPaise: number,
    now: Date,
  ): Promise<void> {
    const refundId = randomUUID();
    await tx.insert(refund).values({
      id: refundId,
      sourceType,
      sourceId: orderId,
      orderId,
      amountPaise,
      status: 'REQUESTED',
    });
    await this.o.outbox.add(tx, {
      type: 'RefundRequested',
      schemaVersion: '1.0',
      aggregate: { type: 'Refund', id: refundId, version: 1 },
      payload: { refundId, sourceType, sourceId: orderId, orderId, amountPaise },
    });
    await this.o.scheduler.schedule(tx, {
      jobType: 'SendRefund',
      queue: QUEUES.refunds,
      dedupKey: refundJobKey(refundId, 1),
      payload: { refundId, attempt: 1 },
      dueAt: now,
    });
  }

  /** Records a confirmed refund once: refund CONFIRMED, REFUND ledger row, RefundConfirmed. */
  async confirmRefund(refundId: string, gatewayRefundId: string): Promise<boolean> {
    const { db, clock } = this.o;
    return db.transaction(async (tx) => {
      const [r] = await tx.select().from(refund).where(eq(refund.id, refundId));
      if (!r) throw new Error(`refund ${refundId} not found`);
      const [order] = await tx.select().from(paymentOrder).where(eq(paymentOrder.id, r.orderId));
      await tx.execute(
        sql`SELECT 1 FROM fee_obligation WHERE id = ${order!.obligationId} FOR UPDATE`,
      );
      const [current] = await tx.select().from(refund).where(eq(refund.id, refundId));
      if (current!.status === 'CONFIRMED') return false;
      const now = clock.now();
      await tx
        .update(refund)
        .set({ status: 'CONFIRMED', gatewayRefundId, attempts: current!.attempts + 1 })
        .where(eq(refund.id, refundId));
      await tx.insert(ledgerEntry).values({
        id: randomUUID(),
        obligationId: order!.obligationId,
        orderId: r.orderId,
        refundId,
        kind: 'REFUND',
        amountPaise: -r.amountPaise,
        at: now,
      });
      const [obligation] = await tx
        .select()
        .from(feeObligation)
        .where(eq(feeObligation.id, order!.obligationId));
      await this.o.outbox.add(tx, {
        type: 'RefundConfirmed',
        schemaVersion: '1.0',
        aggregate: { type: 'Refund', id: refundId, version: 3 },
        payload: {
          refundId,
          sourceType: r.sourceType,
          sourceId: r.sourceId,
          candidateId: obligation!.candidateId,
          amountPaise: r.amountPaise,
          confirmedAt: now.toISOString(),
        },
      });
      return true;
    });
  }
}
