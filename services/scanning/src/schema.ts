import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  customType,
  index,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });
const tz = (name: string) => timestamp(name, { withTimezone: true });

export const sessionStatus = pgEnum('session_status', ['OPEN', 'COMMITTED']);

/** One per (hub, batch): reopening a batch returns the same session (FR-SCAN-001, 002). data-model.md §7. */
export const uploadSession = pgTable(
  'upload_session',
  {
    id: uuid('id').primaryKey(),
    hubId: text('hub_id').notNull(),
    batchId: text('batch_id').notNull(),
    examId: text('exam_id').notNull(),
    shiftId: text('shift_id').notNull(),
    manifestCount: integer('manifest_count').notNull(),
    /** sha256 over the sorted manifest lines: the same batch id with another manifest is refused. */
    manifestHash: bytea('manifest_hash').notNull(),
    status: sessionStatus('status').notNull(),
    openedAt: tz('opened_at').notNull(),
    committedAt: tz('committed_at'),
  },
  (t) => [unique('one_session_per_batch').on(t.hubId, t.batchId)],
);

/**
 * EXPECTED until the sheet arrives, then RECEIVED (a new sheet, waiting for the ingest worker), DUPLICATE (the same
 * sheet and checksum already came in another batch) or CONFLICT (same sheet, different checksum). The ingest worker
 * moves RECEIVED to ACCEPTED or QUARANTINED.
 */
export const entryStatus = pgEnum('entry_status', [
  'EXPECTED',
  'RECEIVED',
  'ACCEPTED',
  'QUARANTINED',
  'DUPLICATE',
  'CONFLICT',
]);

export const manifestEntry = pgTable(
  'manifest_entry',
  {
    sessionId: uuid('session_id')
      .notNull()
      .references(() => uploadSession.id),
    /** '{exam}:{shift}:{roll}:{serial}' */
    sheetKey: text('sheet_key').notNull(),
    sha256: bytea('sha256').notNull(),
    status: entryStatus('status').notNull(),
    /** The logical sheet this entry delivered (or duplicated, or conflicted with). */
    sheetId: uuid('sheet_id'),
    receivedAt: tz('received_at'),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.sheetKey] }),
    index('manifest_entry_sheet').on(t.sheetId),
    check(
      'received_has_sheet',
      sql`${t.status} = 'EXPECTED' OR (${t.sheetId} IS NOT NULL AND ${t.receivedAt} IS NOT NULL)`,
    ),
  ],
);

/** RECEIVED until ingested; then ACCEPTED (responses stored) or QUARANTINED (corrupt image). */
export const sheetState = pgEnum('sheet_state', ['RECEIVED', 'ACCEPTED', 'QUARANTINED']);

export const answerSheet = pgTable(
  'answer_sheet',
  {
    id: uuid('id').primaryKey(),
    examId: text('exam_id').notNull(),
    shiftId: text('shift_id').notNull(),
    rollNo: text('roll_no').notNull(),
    sheetSerial: text('sheet_serial').notNull(),
    sha256: bytea('sha256').notNull(),
    /** sheets/{exam}/{shift}/{roll}/{serial}/{sha256}.png: a different scan never overwrites this one. */
    objectKey: text('object_key').notNull(),
    hubId: text('hub_id').notNull(),
    batchId: text('batch_id').notNull(),
    state: sheetState('state').notNull(),
    /** 1 for the first scan; +1 each time a rescan replaces a QUARANTINED one (older scans in sheet_scan_history). */
    scanNo: integer('scan_no').notNull().default(1),
    uploadedAt: tz('uploaded_at').notNull(),
    ingestedAt: tz('ingested_at'),
    /** False when the scanner's recognition data is missing or does not match the sheet (manual review, L3). */
    readable: boolean('readable'),
    /** NO_OMR_DATA or ROLL_MISMATCH when not readable; the reason a sheet was QUARANTINED otherwise. */
    reason: text('reason'),
  },
  // Invariant 4: no duplicate logical sheet (FR-SCAN-003).
  (t) => [unique('one_logical_sheet').on(t.examId, t.shiftId, t.rollNo, t.sheetSerial)],
);

/** Scans a rescan replaced (FR-SCAN-007): only a QUARANTINED scan is ever replaced, and it is kept here. */
export const sheetScanHistory = pgTable(
  'sheet_scan_history',
  {
    sheetId: uuid('sheet_id')
      .notNull()
      .references(() => answerSheet.id),
    scanNo: integer('scan_no').notNull(),
    sha256: bytea('sha256').notNull(),
    objectKey: text('object_key').notNull(),
    hubId: text('hub_id').notNull(),
    batchId: text('batch_id').notNull(),
    state: sheetState('state').notNull(),
    reason: text('reason'),
    uploadedAt: tz('uploaded_at').notNull(),
    replacedAt: tz('replaced_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.sheetId, t.scanNo] })],
);

/** Same sheet key, different checksum: kept for review, never overwrites the sheet (FR-SCAN-003). */
export const sheetConflict = pgTable(
  'sheet_conflict',
  {
    sheetId: uuid('sheet_id')
      .notNull()
      .references(() => answerSheet.id),
    otherSha256: bytea('other_sha256').notNull(),
    otherObjectKey: text('other_object_key').notNull(),
    hubId: text('hub_id').notNull(),
    batchId: text('batch_id').notNull(),
    at: tz('at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.sheetId, t.otherSha256] })],
);

/** Recognised responses per question (FR-SCAN-009): re-scoring never reads the images again. */
export const sheetResponse = pgTable(
  'sheet_response',
  {
    sheetId: uuid('sheet_id')
      .notNull()
      .references(() => answerSheet.id),
    qNo: smallint('q_no').notNull(),
    /** '' blank, 'A' or 'AC' marked options, '?' unreadable mark. */
    marked: text('marked').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.sheetId, t.qNo] }),
    check('question_in_range', sql`${t.qNo} BETWEEN 1 AND 150`),
  ],
);

export const tables = {
  uploadSession,
  manifestEntry,
  answerSheet,
  sheetScanHistory,
  sheetConflict,
  sheetResponse,
};
