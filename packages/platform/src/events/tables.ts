import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * Tables every service has (data-model.md §0). They live in the service's own schema and are created by
 * `runPlatformMigrations`, so services do not redeclare them in their own Drizzle schema.
 */

/** Transactional outbox: written in the same transaction as the state change; the relay publishes it. */
export const outbox = pgTable(
  'outbox',
  {
    seq: bigserial('seq', { mode: 'number' }).primaryKey(),
    eventId: uuid('event_id').notNull().unique(),
    eventType: text('event_type').notNull(),
    schemaVersion: text('schema_version').notNull(),
    aggregateType: text('aggregate_type').notNull(),
    aggregateId: text('aggregate_id').notNull(),
    aggregateVersion: bigint('aggregate_version', { mode: 'number' }).notNull(),
    payload: jsonb('payload').notNull(),
    traceId: text('trace_id').notNull(),
    causationId: uuid('causation_id'),
    /** Null for events (published to ph.events); a work queue name for jobs (published to ph.jobs). */
    jobQueue: text('job_queue'),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
  },
  (t) => [
    index('outbox_unpublished')
      .on(t.seq)
      .where(sql`${t.publishedAt} IS NULL`),
    uniqueIndex('outbox_aggregate_version').on(
      t.aggregateType,
      t.aggregateId,
      t.aggregateVersion,
      t.eventType,
      t.schemaVersion,
    ),
  ],
);

/** One row per (consumer, event) processed, written in the same transaction as the effect. */
export const inbox = pgTable(
  'inbox',
  {
    consumer: text('consumer').notNull(),
    eventId: uuid('event_id').notNull(),
    processedAt: timestamp('processed_at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.consumer, t.eventId] })],
);

/** Last applied aggregate version per projected aggregate (drop older, detect gaps). */
export const projectionCursor = pgTable(
  'projection_cursor',
  {
    aggregateType: text('aggregate_type').notNull(),
    aggregateId: text('aggregate_id').notNull(),
    appliedVersion: bigint('applied_version', { mode: 'number' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.aggregateType, t.aggregateId] })],
);

/** Delayed work on platform time (ADR-006): released into the outbox exactly once, never before `due_at`. */
export const scheduledJob = pgTable(
  'scheduled_job',
  {
    id: uuid('id').primaryKey(),
    jobType: text('job_type').notNull(),
    /** The work queue the job is released to. */
    jobQueue: text('job_queue').notNull(),
    /** e.g. 'reconcile:order:<id>:2'; scheduling the same key twice is a no-op. */
    dedupKey: text('dedup_key').notNull().unique(),
    payload: jsonb('payload').notNull(),
    dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
    releasedAt: timestamp('released_at', { withTimezone: true }),
    traceId: text('trace_id').notNull(),
  },
  (t) => [
    index('scheduled_job_due')
      .on(t.dueAt)
      .where(sql`${t.releasedAt} IS NULL`),
  ],
);

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });

/**
 * Responses to requests that carried an `Idempotency-Key` (openapi.yaml): a repeat with the same key and body gets the
 * stored response; the same key with another body is refused. Written in the request's own transaction.
 */
export const idempotencyKey = pgTable(
  'idempotency_key',
  {
    /** Whose key: e.g. the caller's user id, so two callers never share one. */
    scope: text('scope').notNull(),
    key: text('key').notNull(),
    requestHash: bytea('request_hash').notNull(),
    statusCode: integer('status_code').notNull(),
    body: jsonb('body').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.scope, t.key] })],
);
