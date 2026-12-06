import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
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
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });
const tz = (name: string) => timestamp(name, { withTimezone: true });

/** What the card prints about the candidate (FR-CARD-001), from ApplicationSubmitted. PII stays in this database. */
export interface Printable {
  readonly fullName: string;
  readonly dob: string;
  readonly gender: string;
  readonly guardianName: string;
  readonly photoIdType: string;
  readonly photoIdLast4: string;
}

/** Centre and shift details printed on the card, from CentreShiftConfigured. */
export interface Venue {
  readonly name: string;
  readonly address: string;
  readonly startsAt: string;
  readonly reportingAt: string;
  readonly gateClosesAt: string;
}

/**
 * The candidate side of a card, projected from ApplicationSubmitted and ApplicationCorrected (full state, newer
 * application versions only) and CandidatePhotoChanged (newer photo versions only). data-model.md §6.
 */
export const cardCandidate = pgTable('card_candidate', {
  candidateId: uuid('candidate_id').primaryKey(),
  applicationId: uuid('application_id').notNull(),
  examId: text('exam_id').notNull(),
  rollNo: text('roll_no').notNull(),
  printable: jsonb('printable').$type<Printable>().notNull(),
  needsGroundFloor: boolean('needs_ground_floor').notNull(),
  needsScribe: boolean('needs_scribe').notNull(),
  /** Keys in the application bucket (admitcard may read it, ADR-004). */
  photoKey: text('photo_key').notNull(),
  photoVersion: integer('photo_version').notNull(),
  signatureKey: text('signature_key').notNull(),
  /** The application's aggregate version: a correction raises it, and a card printed from an older one is stale. */
  version: integer('version').notNull().default(1),
});

/** The candidate's current seat, projected from AllocationChanged (newer allocation versions only). */
export const cardSeat = pgTable(
  'card_seat',
  {
    candidateId: uuid('candidate_id').primaryKey(),
    examId: text('exam_id').notNull(),
    allocationVersion: integer('allocation_version').notNull(),
    active: boolean('active').notNull(),
    centreShiftId: text('centre_shift_id'),
    seatKind: text('seat_kind'),
  },
  (t) => [
    index('card_seat_exam')
      .on(t.examId, t.candidateId)
      .where(sql`${t.active}`),
  ],
);

/** Centre and shift details, projected from CentreShiftConfigured (newer versions only). */
export const cardVenue = pgTable('card_venue', {
  centreShiftId: text('centre_shift_id').primaryKey(),
  examId: text('exam_id').notNull(),
  centreCode: text('centre_code').notNull(),
  shiftId: text('shift_id').notNull(),
  venue: jsonb('venue').$type<Venue>().notNull(),
  version: bigint('version', { mode: 'number' }).notNull(),
});

/** Exams whose cards were released: the reconciler keeps them complete. */
export const cardRelease = pgTable('card_release', {
  examId: text('exam_id').primaryKey(),
  releasedAt: tz('released_at').notNull(),
  releasedBy: text('released_by').notNull(),
});

export const cardStatus = pgEnum('card_status', [
  'PENDING',
  'QUEUED',
  'GENERATING',
  'READY',
  'FAILED',
  'SUPERSEDED',
  'WITHDRAWN',
]);

/** One row per card version (FR-CARD-003). The PDF is at `object_key` once READY (FR-CARD-004). */
export const admitCard = pgTable(
  'admit_card',
  {
    candidateId: uuid('candidate_id').notNull(),
    version: integer('version').notNull(),
    examId: text('exam_id').notNull(),
    status: cardStatus('status').notNull(),
    /** The seat and photo this version prints; a newer one supersedes it (Scenarios 3 and 5). */
    allocationVersion: integer('allocation_version').notNull(),
    centreShiftId: text('centre_shift_id').notNull(),
    photoVersion: integer('photo_version').notNull(),
    /** The application version whose printable data this card shows (FR-CARD-001A). */
    candidateVersion: integer('candidate_version').notNull().default(1),
    objectKey: text('object_key'),
    sha256: bytea('sha256'),
    /** sha256 of the QR token printed on the card; the token itself is derived from a secret, never stored. */
    qrTokenHash: bytea('qr_token_hash').notNull(),
    attempts: integer('attempts').notNull().default(0),
    /** When the job was last sent; the reconciler resends a job that is lost (operations.md §3). */
    queuedAt: tz('queued_at').notNull(),
    /** When a worker last started drawing it. */
    startedAt: tz('started_at'),
    generatedAt: tz('generated_at'),
    invalidatedAt: tz('invalidated_at'),
    invalidReason: text('invalid_reason'),
    error: text('error'),
  },
  (t) => [
    primaryKey({ columns: [t.candidateId, t.version] }),
    uniqueIndex('admit_card_qr').on(t.qrTokenHash),
    // Invariant 8: one current card per candidate.
    uniqueIndex('one_current_card')
      .on(t.candidateId)
      .where(sql`${t.status} NOT IN ('SUPERSEDED', 'WITHDRAWN')`),
    // One object per card version (FR-CARD-004, Scenario 4).
    uniqueIndex('one_object_per_card')
      .on(t.objectKey)
      .where(sql`${t.objectKey} IS NOT NULL`),
    check(
      'ready_has_object',
      sql`${t.status} <> 'READY' OR (${t.objectKey} IS NOT NULL AND ${t.sha256} IS NOT NULL)`,
    ),
    index('admit_card_exam_status').on(t.examId, t.status),
  ],
);

export const jobPriority = pgEnum('job_priority', ['PRIORITY', 'BULK']);

/** One job per (candidate, card version) (FR-CARD-002); `enqueue_seq` orders the queue for status pages. */
export const cardJob = pgTable(
  'card_job',
  {
    candidateId: uuid('candidate_id').notNull(),
    cardVersion: integer('card_version').notNull(),
    priority: jobPriority('priority').notNull(),
    enqueueSeq: bigserial('enqueue_seq', { mode: 'number' }).notNull(),
    /** QUEUED | DONE | FAILED (the card could not be drawn; the job is closed) | CANCELLED (its card was superseded) */
    status: text('status').notNull(),
    /** Times the job was (re)sent to the queue: 1 at release, +1 per reconciler resend. */
    sends: integer('sends').notNull().default(1),
    doneAt: tz('done_at'),
  },
  (t) => [
    primaryKey({ columns: [t.candidateId, t.cardVersion] }),
    check('job_status_known', sql`${t.status} IN ('QUEUED', 'DONE', 'FAILED', 'CANCELLED')`),
  ],
);

export const tables = {
  cardCandidate,
  cardSeat,
  cardVenue,
  cardRelease,
  admitCard,
  cardJob,
};
