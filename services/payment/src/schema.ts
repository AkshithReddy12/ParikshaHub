import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

const tz = (name: string) => timestamp(name, { withTimezone: true });

export const obligationKind = pgEnum('obligation_kind', ['EXAM_FEE', 'OBJECTION_FEE']);
export const obligationStatus = pgEnum('obligation_status', ['DUE', 'PAID', 'WAIVED', 'CANCELLED']);

/** What a candidate owes for one application or objection (data-model.md §4). */
export const feeObligation = pgTable(
  'fee_obligation',
  {
    id: uuid('id').primaryKey(),
    kind: obligationKind('kind').notNull(),
    /** Application id or objection id. */
    sourceId: text('source_id').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    amountPaise: bigint('amount_paise', { mode: 'number' }).notNull(),
    status: obligationStatus('status').notNull(),
    paidOrderId: uuid('paid_order_id'),
    version: bigint('version', { mode: 'number' }).notNull().default(1),
  },
  (t) => [
    // One obligation per application / objection.
    unique('fee_obligation_source').on(t.kind, t.sourceId),
    check('amount_not_negative', sql`${t.amountPaise} >= 0`),
    check('paid_has_order', sql`(${t.status} = 'PAID') = (${t.paidOrderId} IS NOT NULL)`),
  ],
);

export const orderStatus = pgEnum('order_status', ['CREATED', 'PENDING', 'SUCCESS', 'FAILED']);

/** One payment attempt. Its id is the gateway idempotency key (FR-PAY-002). */
export const paymentOrder = pgTable(
  'payment_order',
  {
    id: uuid('id').primaryKey(),
    obligationId: uuid('obligation_id')
      .notNull()
      .references(() => feeObligation.id),
    amountPaise: bigint('amount_paise', { mode: 'number' }).notNull(),
    status: orderStatus('status').notNull(),
    gatewayRef: text('gateway_ref').unique(),
    createdAt: tz('created_at').notNull(),
    expiresAt: tz('expires_at').notNull(),
    resolvedAt: tz('resolved_at'),
    /** Why a FAILED order failed: GATEWAY_FAILED, EXPIRED, NO_ANSWER or AMOUNT_MISMATCH (terminal: refunded). */
    failureReason: text('failure_reason'),
    version: bigint('version', { mode: 'number' }).notNull().default(1),
  },
  (t) => [
    // INV 1 / D-10 / FR-PAY-003: at most one open order per obligation.
    uniqueIndex('one_open_order')
      .on(t.obligationId)
      .where(sql`${t.status} IN ('CREATED', 'PENDING')`),
  ],
);

/** Every gateway report (callback or status query), stored before it is processed (FR-PAY-005). */
export const gatewayEvent = pgTable('gateway_event', {
  /** INV 1: each gateway event is processed once. Status queries use 'query:{orderId}:{status}'. */
  gatewayEventId: text('gateway_event_id').primaryKey(),
  orderId: uuid('order_id'),
  kind: text('kind').notNull(),
  reportedStatus: text('reported_status').notNull(),
  raw: jsonb('raw').notNull(),
  signatureOk: boolean('signature_ok').notNull(),
  /** What processing did: CHARGED, DUPLICATE_CHARGE, FAILED, NO_CHANGE, UNKNOWN_ORDER, AMOUNT_MISMATCH. */
  outcome: text('outcome'),
  receivedAt: tz('received_at').notNull(),
  processedAt: tz('processed_at'),
});

export const ledgerKind = pgEnum('ledger_kind', [
  'CHARGE',
  'DUPLICATE_CHARGE',
  /** The gateway took a different amount than the order's: recorded, never counted, refunded. */
  'MISMATCHED_CHARGE',
  'REFUND',
]);

/** Append-only (trigger in the migration). One net charge per obligation. */
export const ledgerEntry = pgTable(
  'ledger_entry',
  {
    id: uuid('id').primaryKey(),
    obligationId: uuid('obligation_id')
      .notNull()
      .references(() => feeObligation.id),
    orderId: uuid('order_id').references(() => paymentOrder.id),
    refundId: uuid('refund_id'),
    kind: ledgerKind('kind').notNull(),
    /** +charge, -refund. */
    amountPaise: bigint('amount_paise', { mode: 'number' }).notNull(),
    at: tz('at').notNull(),
  },
  (t) => [
    unique('ledger_order_kind').on(t.orderId, t.kind),
    // INV 1: one counted charge per obligation.
    uniqueIndex('one_charge_per_obligation')
      .on(t.obligationId)
      .where(sql`${t.kind} = 'CHARGE'`),
  ],
);

export const refundStatus = pgEnum('refund_status', [
  'REQUESTED',
  'SENT',
  'CONFIRMED',
  'FAILED_RETRYABLE',
]);

export const refund = pgTable(
  'refund',
  {
    id: uuid('id').primaryKey(),
    /** 'OBJECTION_UPHELD' | 'DUPLICATE_ORDER' | 'AMOUNT_MISMATCH'. */
    sourceType: text('source_type').notNull(),
    /** Objection id or duplicate order id. */
    sourceId: text('source_id').notNull(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => paymentOrder.id),
    amountPaise: bigint('amount_paise', { mode: 'number' }).notNull(),
    status: refundStatus('status').notNull(),
    gatewayRefundId: text('gateway_refund_id').unique(),
    attempts: integer('attempts').notNull().default(0),
  },
  (t) => [
    // INV 1: refunded exactly once per source.
    unique('refund_source').on(t.sourceType, t.sourceId),
    uniqueIndex('one_refund_per_order').on(t.orderId),
  ],
);

export const tables = { feeObligation, paymentOrder, gatewayEvent, ledgerEntry, refund };
