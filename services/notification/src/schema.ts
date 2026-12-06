import { index, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

const tz = (name: string) => timestamp(name, { withTimezone: true });

/**
 * One row per logical notification (data-model.md §10, FR-NOT-003). The id is
 * `{examId}:{candidateId}:{event}:{sourceVersion}`,
 * so the same source change can never notify a candidate twice, however often its event is delivered. Channel
 * deliveries (WhatsApp, SMS, receipts) come with Scenario 13; until then `channel` is LOG: the notification is written
 * to the service log once, when the row is created.
 */
export const notification = pgTable(
  'notification',
  {
    id: text('id').primaryKey(),
    candidateId: uuid('candidate_id').notNull(),
    examId: text('exam_id').notNull(),
    /** SEAT_CHANGED | SEAT_WITHDRAWN (more with Scenario 13). */
    type: text('type').notNull(),
    sourceVersion: text('source_version').notNull(),
    templateData: jsonb('template_data').notNull(),
    channel: text('channel').notNull().default('LOG'),
    createdAt: tz('created_at').notNull(),
  },
  (t) => [index('notification_candidate').on(t.candidateId, t.createdAt)],
);

export const tables = { notification };
