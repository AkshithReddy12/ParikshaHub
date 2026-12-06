import {
  foreignKey,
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

/**
 * Operator alerts (FR-SCAN-005, NFR-OPS-004): one row per kind and source, here one per hub and batch with quarantined
 * sheets. OPEN while any of its sheets is unresolved; RESOLVED once a rescan of each is accepted. A sheet added to a
 * RESOLVED or acknowledged alert opens it again and clears the acknowledgement: there is something new to look at.
 */
export const opsAlert = pgTable(
  'ops_alert',
  {
    id: uuid('id').primaryKey(),
    /** SHEET_QUARANTINED (more kinds with their scenarios). */
    kind: text('kind').notNull(),
    hubId: text('hub_id').notNull(),
    batchId: text('batch_id').notNull(),
    /** OPEN | RESOLVED. */
    status: text('status').notNull(),
    openedAt: tz('opened_at').notNull(),
    updatedAt: tz('updated_at').notNull(),
    resolvedAt: tz('resolved_at'),
    acknowledgedBy: uuid('acknowledged_by'),
    acknowledgedAt: tz('acknowledged_at'),
  },
  (t) => [
    uniqueIndex('ops_alert_source').on(t.kind, t.hubId, t.batchId),
    index('ops_alert_status').on(t.status, t.openedAt),
  ],
);

/** One quarantined scan of a sheet on an alert: the scan number keeps a rescan that is quarantined again apart. */
export const opsAlertSheet = pgTable(
  'ops_alert_sheet',
  {
    sheetId: uuid('sheet_id').notNull(),
    scanNo: integer('scan_no').notNull(),
    alertId: uuid('alert_id').notNull(),
    sheetKey: text('sheet_key').notNull(),
    reason: text('reason').notNull(),
    objectKey: text('object_key').notNull(),
    quarantinedAt: tz('quarantined_at').notNull(),
    resolvedAt: tz('resolved_at'),
  },
  (t) => [
    primaryKey({ columns: [t.sheetId, t.scanNo] }),
    foreignKey({ columns: [t.alertId], foreignColumns: [opsAlert.id] }),
    index('ops_alert_sheet_alert').on(t.alertId),
  ],
);

/**
 * The latest accepted rescan of each sheet that had been quarantined. Kept so a SheetQuarantined that arrives after the
 * rescan that cleared it (events of different types can overtake each other on retry) is filed already resolved.
 */
export const sheetCleared = pgTable('sheet_cleared', {
  sheetId: uuid('sheet_id').primaryKey(),
  scanNo: integer('scan_no').notNull(),
  clearedAt: tz('cleared_at').notNull(),
});

export const tables = { notification, opsAlert, opsAlertSheet, sheetCleared };
