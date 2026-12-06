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
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });
const tz = (name: string) => timestamp(name, { withTimezone: true });

/**
 * Candidates as allocation sees them, projected from ApplicationSubmitted and FeePaid / FeeWaived (data-model.md §5).
 * Allocation never reads the application database.
 */
export const allocCandidate = pgTable(
  'alloc_candidate',
  {
    candidateId: uuid('candidate_id').primaryKey(),
    applicationId: uuid('application_id').notNull().unique(),
    examId: text('exam_id').notNull(),
    submittedAt: tz('submitted_at').notNull(),
    districtPrefs: text('district_prefs').array().notNull(),
    needsGroundFloor: boolean('needs_ground_floor').notNull(),
    needsScribe: boolean('needs_scribe').notNull(),
    /** PAID or WAIVED (D-15). Only these are eligible. */
    feeSettled: boolean('fee_settled').notNull().default(false),
  },
  (t) => [
    // The snapshot reads eligible candidates in allocation order (FR-ALLOC-002 step 1).
    index('alloc_candidate_eligible')
      .on(t.examId, t.submittedAt, t.applicationId)
      .where(sql`${t.feeSettled}`),
  ],
);

/** A fee settled before allocation saw the application (events from two producers can arrive in either order). */
export const allocSettledFee = pgTable('alloc_settled_fee', {
  applicationId: uuid('application_id').primaryKey(),
});

/** Proximity policy versions, projected from ProximityPolicyPublished. */
export const allocProximity = pgTable(
  'alloc_proximity',
  {
    version: integer('version').notNull(),
    districtCode: text('district_code').notNull(),
    nearby: text('nearby').array().notNull(),
  },
  (t) => [primaryKey({ columns: [t.version, t.districtCode] })],
);

/**
 * Capacity per centre-shift (from CentreShiftConfigured) and the seats claimed against it. The checks are invariant 2:
 * a claim that would overfill a centre-shift fails in the database, whatever the code does (FR-ALLOC-003).
 */
export const seatCounter = pgTable(
  'seat_counter',
  {
    centreShiftId: text('centre_shift_id').primaryKey(),
    examId: text('exam_id').notNull(),
    districtCode: text('district_code').notNull(),
    centreCode: text('centre_code').notNull(),
    shiftId: text('shift_id').notNull(),
    status: text('status').notNull(),
    capGeneral: integer('cap_general').notNull(),
    capGroundFloor: integer('cap_ground_floor').notNull(),
    capScribe: integer('cap_scribe').notNull(),
    usedGeneral: integer('used_general').notNull().default(0),
    /** Includes scribe seats. */
    usedGroundFloor: integer('used_ground_floor').notNull().default(0),
    usedScribe: integer('used_scribe').notNull().default(0),
    /** Ground-floor seats left after pass 1, given to general candidates (D-03, FR-ALLOC-002 step 3). */
    releasedGfToGeneral: integer('released_gf_to_general').notNull().default(0),
    /** The CentreShiftConfigured version applied; older versions are ignored. */
    configVersion: bigint('config_version', { mode: 'number' }).notNull(),
  },
  (t) => [
    check('status_known', sql`${t.status} IN ('ACTIVE', 'CANCELLED')`),
    check(
      'caps_valid',
      sql`${t.capGeneral} >= 0 AND ${t.capGroundFloor} >= 0 AND ${t.capScribe} >= 0 AND ${t.capScribe} <= ${t.capGroundFloor}`,
    ),
    check(
      'used_non_negative',
      sql`${t.usedGeneral} >= 0 AND ${t.usedGroundFloor} >= 0 AND ${t.usedScribe} >= 0 AND ${t.releasedGfToGeneral} >= 0`,
    ),
    check('scribe_within_cap', sql`${t.usedScribe} <= ${t.capScribe}`),
    check('scribe_within_ground_floor', sql`${t.usedScribe} <= ${t.usedGroundFloor}`),
    check(
      'ground_floor_within_cap',
      sql`${t.usedGroundFloor} + ${t.releasedGfToGeneral} <= ${t.capGroundFloor}`,
    ),
    check(
      'general_within_cap',
      sql`${t.usedGeneral} <= ${t.capGeneral} + ${t.releasedGfToGeneral}`,
    ),
    index('seat_counter_exam').on(t.examId),
  ],
);

/** The frozen input of a run (FR-ALLOC-001): its body is in object storage, its hash here. */
export const allocationSnapshot = pgTable('allocation_snapshot', {
  id: uuid('id').primaryKey(),
  examId: text('exam_id').notNull(),
  frozenAt: tz('frozen_at').notNull(),
  proximityVersion: integer('proximity_version').notNull(),
  candidateCount: integer('candidate_count').notNull(),
  centreShiftCount: integer('centre_shift_count').notNull(),
  /** sha256 of the canonical snapshot bytes (before compression). */
  snapshotHash: bytea('snapshot_hash').notNull(),
  objectKey: text('object_key').notNull(),
  /**
   * sha256 of every centre-shift's status and capacities for the exam when the snapshot was frozen. The worker checks
   * it before each chunk: a capacity change or cancellation mid-run fails the run instead of writing a stale result.
   */
  configFingerprint: text('config_fingerprint').notNull(),
});

export const runType = pgEnum('run_type', ['BASE', 'DELTA']);
export const runStatus = pgEnum('run_status', [
  'QUEUED',
  'RUNNING',
  'COMPUTED',
  'FINALISED',
  'FAILED',
]);

export const allocationRun = pgTable(
  'allocation_run',
  {
    id: uuid('id').primaryKey(),
    examId: text('exam_id').notNull(),
    /** 1, 2, … per exam, in request order. */
    runNo: integer('run_no').notNull(),
    type: runType('type').notNull(),
    /** Set when the worker freezes the input; a verification run reuses the snapshot of the run it checks. */
    snapshotId: uuid('snapshot_id').references(() => allocationSnapshot.id),
    parentRunId: uuid('parent_run_id').references((): AnyPgColumn => allocationRun.id),
    /** A verification run (verifyOnly): recomputes this run's snapshot and compares hashes, writes nothing. */
    verifyOf: uuid('verify_of').references((): AnyPgColumn => allocationRun.id),
    algorithmVersion: text('algorithm_version').notNull(),
    cause: jsonb('cause').notNull(),
    status: runStatus('status').notNull(),
    resultHash: bytea('result_hash'),
    /** Candidates in the snapshot; `written` of them are stored. Chunks commit with `written`, so a crash resumes. */
    total: integer('total'),
    written: integer('written').notNull().default(0),
    allocatedCount: integer('allocated_count'),
    exceptionCount: integer('exception_count'),
    /** Preference ranks, seat kinds and exception reasons (the run summary). */
    summary: jsonb('summary'),
    /** Last allocation id whose AllocationChanged is in the outbox, after approval. */
    publishCursor: uuid('publish_cursor'),
    publishedAt: tz('published_at'),
    requestedBy: text('requested_by').notNull(),
    approvedBy: text('approved_by'),
    createdAt: tz('created_at').notNull(),
    computedAt: tz('computed_at'),
    finalisedAt: tz('finalised_at'),
    error: text('error'),
  },
  (t) => [
    unique('allocation_run_no').on(t.examId, t.runNo),
    check('base_has_no_parent', sql`(${t.type} = 'BASE') = (${t.parentRunId} IS NULL)`),
    check('written_within_total', sql`${t.total} IS NULL OR ${t.written} <= ${t.total}`),
    // One base run per exam that has not failed (FR-ALLOC-007): a second needs explicit approval, not a retry.
    uniqueIndex('one_live_base_run')
      .on(t.examId)
      .where(sql`${t.type} = 'BASE' AND ${t.verifyOf} IS NULL AND ${t.status} <> 'FAILED'`),
  ],
);

export const seatKind = pgEnum('seat_kind', ['GENERAL', 'GROUND_FLOOR', 'SCRIBE']);

export const allocation = pgTable(
  'allocation',
  {
    id: uuid('id').primaryKey(),
    runId: uuid('run_id')
      .notNull()
      .references(() => allocationRun.id),
    candidateId: uuid('candidate_id').notNull(),
    examId: text('exam_id').notNull(),
    centreShiftId: text('centre_shift_id')
      .notNull()
      .references(() => seatCounter.centreShiftId),
    seatKind: seatKind('seat_kind').notNull(),
    /** 1, 2, … per candidate. */
    allocationVersion: integer('allocation_version').notNull(),
    active: boolean('active').notNull(),
    /** A resolution run took back a ground-floor seat the base run had released (undone if the run is discarded). */
    fromReleased: boolean('from_released').notNull().default(false),
    /**
     * The relocation run that took this seat away (its centre-shift was cancelled). Set with `active` false in the same
     * chunk; if that run is discarded, the seat is active again.
     */
    supersededByRun: uuid('superseded_by_run').references((): AnyPgColumn => allocationRun.id),
  },
  (t) => [
    unique('allocation_candidate_version').on(t.candidateId, t.examId, t.allocationVersion),
    // Invariant 3: at most one active seat per candidate per exam (FR-ALLOC-004).
    uniqueIndex('one_active_seat')
      .on(t.candidateId, t.examId)
      .where(sql`${t.active}`),
    index('allocation_by_run').on(t.runId, t.id),
    index('allocation_superseded_by_run')
      .on(t.supersededByRun)
      .where(sql`${t.supersededByRun} IS NOT NULL`),
    // A relocation run's candidates: active seats in a centre-shift (cancelled ones are few).
    index('allocation_active_by_shift')
      .on(t.centreShiftId)
      .where(sql`${t.active}`),
  ],
);

export const allocationException = pgTable(
  'allocation_exception',
  {
    candidateId: uuid('candidate_id').notNull(),
    runId: uuid('run_id')
      .notNull()
      .references(() => allocationRun.id),
    /** NO_ACCESSIBLE_SEAT | NO_SEAT_IN_RANGE */
    reason: text('reason').notNull(),
    resolvedRunId: uuid('resolved_run_id').references(() => allocationRun.id),
  },
  (t) => [
    primaryKey({ columns: [t.candidateId, t.runId] }),
    check('reason_known', sql`${t.reason} IN ('NO_ACCESSIBLE_SEAT', 'NO_SEAT_IN_RANGE')`),
  ],
);

export const tables = {
  allocCandidate,
  allocSettledFee,
  allocProximity,
  seatCounter,
  allocationSnapshot,
  allocationRun,
  allocation,
  allocationException,
};
