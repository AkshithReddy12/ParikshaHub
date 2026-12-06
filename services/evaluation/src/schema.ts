import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  customType,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });
const tz = (name: string) => timestamp(name, { withTimezone: true });

/** Roll number to candidate, from ApplicationSubmitted / ApplicationCorrected (newer aggregate versions win). */
export const evalCandidate = pgTable(
  'eval_candidate',
  {
    candidateId: uuid('candidate_id').primaryKey(),
    examId: text('exam_id').notNull(),
    rollNo: text('roll_no').notNull(),
    version: bigint('version', { mode: 'number' }).notNull(),
  },
  (t) => [unique('one_candidate_per_roll').on(t.examId, t.rollNo)],
);

/**
 * SCORABLE: the machine read the sheet. NEEDS_REVIEW: it could not (no recognition data, or another roll number);
 * not scored until manual review, which comes with Scenario 8.
 */
export const evalSheetState = pgEnum('eval_sheet_state', ['SCORABLE', 'NEEDS_REVIEW']);

/** Projection of SheetAccepted: the responses travel in the event (data-model.md §8). */
export const evalSheet = pgTable(
  'eval_sheet',
  {
    sheetId: uuid('sheet_id').primaryKey(),
    examId: text('exam_id').notNull(),
    shiftId: text('shift_id').notNull(),
    rollNo: text('roll_no').notNull(),
    sha256: bytea('sha256').notNull(),
    /** 150 marks: '' blank, 'A' or 'AC' (several bubbles), '?' the scanner could not tell. */
    responses: text('responses').array().notNull(),
    state: evalSheetState('state').notNull(),
    /** The scan number (SheetAccepted's aggregate version). */
    version: bigint('version', { mode: 'number' }).notNull(),
  },
  (t) => [
    uniqueIndex('one_sheet_per_roll').on(t.examId, t.shiftId, t.rollNo),
    check('responses_150', sql`cardinality(${t.responses}) = 150`),
  ],
);

export const keyStatus = pgEnum('key_status', ['PROVISIONAL', 'REVISED', 'FINAL']);

/** An answer key version for one shift's paper: immutable once published (FR-KEY-001, 004). */
export const keyVersion = pgTable(
  'key_version',
  {
    id: uuid('id').primaryKey(),
    examId: text('exam_id').notNull(),
    shiftId: text('shift_id').notNull(),
    number: integer('number').notNull(),
    status: keyStatus('status').notNull(),
    reason: text('reason').notNull(),
    parentId: uuid('parent_id'),
    /** FR-KEY-006: every version of one publication commits together. */
    publishBatch: uuid('publish_batch').notNull(),
    contentHash: bytea('content_hash').notNull(),
    publishedBy: text('published_by').notNull(),
    publishedAt: tz('published_at').notNull(),
  },
  (t) => [
    unique('key_number').on(t.examId, t.shiftId, t.number),
    uniqueIndex('one_final_key')
      .on(t.examId, t.shiftId)
      .where(sql`${t.status} = 'FINAL'`),
    index('key_batch').on(t.publishBatch),
  ],
);

export const keyQuestion = pgTable(
  'key_question',
  {
    keyVersionId: uuid('key_version_id')
      .notNull()
      .references(() => keyVersion.id),
    qNo: smallint('q_no').notNull(),
    /** {'B'} or {'B','D'}; empty when dropped. */
    accepted: text('accepted').array().notNull(),
    dropped: boolean('dropped').notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.keyVersionId, t.qNo] }),
    check('q_range', sql`${t.qNo} BETWEEN 1 AND 150`),
    check('accepted_or_dropped', sql`${t.dropped} OR cardinality(${t.accepted}) >= 1`),
  ],
);

export const runStatus = pgEnum('run_status', ['RUNNING', 'COMPLETED']);

/** Scoring of one shift against one key version, in chunks (FR-SCORE-004). */
export const scoringRun = pgTable(
  'scoring_run',
  {
    id: uuid('id').primaryKey(),
    examId: text('exam_id').notNull(),
    shiftId: text('shift_id').notNull(),
    keyVersionId: uuid('key_version_id')
      .notNull()
      .references(() => keyVersion.id),
    sagaId: uuid('saga_id').notNull(),
    totalChunks: integer('total_chunks').notNull(),
    status: runStatus('status').notNull(),
    sheetCount: integer('sheet_count'),
    startedAt: tz('started_at').notNull(),
    completedAt: tz('completed_at'),
  },
  (t) => [unique('one_run_per_key').on(t.keyVersionId)],
);

export const chunkStatus = pgEnum('chunk_status', ['PENDING', 'DONE']);

/** A deterministic range of the shift's sheets by sheet id, fixed when the run starts. */
export const scoringChunk = pgTable(
  'scoring_chunk',
  {
    runId: uuid('run_id')
      .notNull()
      .references(() => scoringRun.id),
    chunkNo: integer('chunk_no').notNull(),
    /** Both null for a shift with no sheets yet: the chunk only closes the run. */
    firstSheet: uuid('first_sheet'),
    lastSheet: uuid('last_sheet'),
    status: chunkStatus('status').notNull(),
    scored: integer('scored'),
    completedAt: tz('completed_at'),
  },
  (t) => [primaryKey({ columns: [t.runId, t.chunkNo] })],
);

/**
 * One mark per sheet and key version (FR-SCORE-002, 003; invariants 4 and 5). Raw marks are kept in quarter marks
 * (+4 correct, -1 wrong), so all arithmetic is exact. A mark is never updated: a new key version adds new marks.
 */
export const mark = pgTable(
  'mark',
  {
    id: uuid('id').primaryKey(),
    sheetId: uuid('sheet_id')
      .notNull()
      .references(() => evalSheet.sheetId),
    sheetSha256: bytea('sheet_sha256').notNull(),
    keyVersionId: uuid('key_version_id')
      .notNull()
      .references(() => keyVersion.id),
    scoringRuleVersion: text('scoring_rule_version').notNull(),
    runId: uuid('run_id')
      .notNull()
      .references(() => scoringRun.id),
    rawQuarters: integer('raw_quarters').notNull(),
    correct: smallint('correct').notNull(),
    wrong: smallint('wrong').notNull(),
    blank: smallint('blank').notNull(),
    droppedAwarded: smallint('dropped_awarded').notNull(),
    /** One letter per question: C correct, W wrong, B blank, U unreadable mark (scored as blank), D dropped. */
    outcomes: text('outcomes').notNull(),
    scoredAt: tz('scored_at').notNull(),
  },
  (t) => [
    unique('one_mark_per_key').on(t.sheetId, t.keyVersionId),
    index('mark_run').on(t.runId),
    check('outcomes_150', sql`length(${t.outcomes}) = 150`),
  ],
);

/** A normalisation of a whole exam (FR-SCORE-008, 009): its inputs, statistics and a result hash. */
export const normalisationVersion = pgTable(
  'normalisation_version',
  {
    id: uuid('id').primaryKey(),
    examId: text('exam_id').notNull(),
    number: integer('number').notNull(),
    /** {shiftId: keyVersionId} */
    keyVersions: jsonb('key_versions').$type<Record<string, string>>().notNull(),
    /** {shiftId: {n, sumQuarters, sumSqQuarters, mean, sd, sdZero}}: exact sums, mean and sd to 12 places. */
    shiftStats: jsonb('shift_stats').$type<Record<string, ShiftStats>>().notNull(),
    overallStats: jsonb('overall_stats').$type<ShiftStats>().notNull(),
    ruleVersion: text('rule_version').notNull(),
    reason: text('reason').notNull(),
    sagaId: uuid('saga_id').notNull(),
    resultHash: bytea('result_hash').notNull(),
    createdAt: tz('created_at').notNull(),
  },
  (t) => [unique('normalisation_number').on(t.examId, t.number)],
);

export interface ShiftStats {
  readonly n: number;
  readonly sumQuarters: string;
  readonly sumSqQuarters: string;
  readonly mean: string;
  readonly sd: string;
  readonly sdZero?: boolean;
}

export const normalisedMark = pgTable(
  'normalised_mark',
  {
    normalisationVersionId: uuid('normalisation_version_id')
      .notNull()
      .references(() => normalisationVersion.id),
    markId: uuid('mark_id')
      .notNull()
      .references(() => mark.id),
    shiftId: text('shift_id').notNull(),
    rollNo: text('roll_no').notNull(),
    /** Null for a sheet whose roll number has no application here (yet). */
    candidateId: uuid('candidate_id'),
    rawQuarters: integer('raw_quarters').notNull(),
    /** Exact to 2 places, half-up (away from zero), stored as hundredths. */
    normalisedHundredths: bigint('normalised_hundredths', { mode: 'number' }).notNull(),
    wrong: smallint('wrong').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.normalisationVersionId, t.markId] }),
    index('normalised_candidate').on(t.candidateId),
  ],
);

export const sagaState = pgEnum('saga_state', ['RESCORING', 'NORMALISING', 'DONE']);

/**
 * One per key publication (KEY_PUBLISHED) or normalisation request (NORMALISE): RESCORING until every run it started
 * completes, NORMALISING while the Normalise job runs, then DONE (NFR-MSG-008).
 */
export const saga = pgTable('saga', {
  id: uuid('id').primaryKey(),
  type: text('type').notNull(),
  examId: text('exam_id').notNull(),
  state: sagaState('state').notNull(),
  reason: text('reason').notNull(),
  /** How it ended: the normalisation version it made, or why it made none. */
  outcome: jsonb('outcome').$type<SagaOutcome>(),
  createdAt: tz('created_at').notNull(),
  updatedAt: tz('updated_at').notNull(),
});

export type SagaOutcome =
  | { readonly normalisationVersionId: string; readonly number: number }
  | { readonly skipped: 'SHIFTS_WITHOUT_KEY' | 'NO_MARKS'; readonly shifts?: readonly string[] };

export const tables = {
  evalCandidate,
  evalSheet,
  keyVersion,
  keyQuestion,
  scoringRun,
  scoringChunk,
  mark,
  normalisationVersion,
  normalisedMark,
  saga,
};
