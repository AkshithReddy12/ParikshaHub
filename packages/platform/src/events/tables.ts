import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  index,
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
