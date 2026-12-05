import { pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/** A message accepted through the gateway; `processedAt` is set by this service's own event consumer. */
export const echo = pgTable('echo', {
  id: uuid('id').primaryKey(),
  ownerId: uuid('owner_id').notNull(),
  message: text('message').notNull(),
  traceId: text('trace_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  processedAt: timestamp('processed_at', { withTimezone: true }),
  /** Trace seen by the consumer: equal to `traceId` when the trace survived gateway → service → broker. */
  processedTraceId: text('processed_trace_id'),
});

export const tables = { echo };
