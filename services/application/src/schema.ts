import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  customType,
  date,
  integer,
  pgEnum,
  pgSequence,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });
const tz = (name: string) => timestamp(name, { withTimezone: true });

/**
 * The application id a candidate gets for an exam the first time they upload or submit, so uploads made before
 * submission already live under `docs/{applicationId}/...` (data-model.md §2).
 */
export const candidateApplication = pgTable(
  'candidate_application',
  {
    examId: text('exam_id').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    applicationId: uuid('application_id').notNull().unique(),
    createdAt: tz('created_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.examId, t.candidateId] })],
);

export const applicationStatus = pgEnum('application_status', ['DRAFT', 'SUBMITTED', 'WITHDRAWN']);
export const feeStatus = pgEnum('fee_status', ['DUE', 'PAID', 'WAIVED']);

/** Roll numbers, assigned at submit. */
export const rollNoSeq = pgSequence('roll_no_seq', { startWith: 1 });

export const application = pgTable(
  'application',
  {
    id: uuid('id')
      .primaryKey()
      .references(() => candidateApplication.applicationId),
    examId: text('exam_id').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    rollNo: text('roll_no').unique(),
    status: applicationStatus('status').notNull(),
    /** Immutable once set (trigger in the migration), D-15 / FR-APP-012. */
    submittedAt: tz('submitted_at'),
    fullName: text('full_name').notNull(),
    dob: date('dob').notNull(),
    gender: text('gender').notNull(),
    guardianName: text('guardian_name').notNull(),
    mobileEnc: bytea('mobile_enc').notNull(),
    mobileHash: bytea('mobile_hash').notNull(),
    mobileLast4: text('mobile_last4').notNull(),
    whatsappCapable: boolean('whatsapp_capable').notNull(),
    photoIdType: text('photo_id_type').notNull(),
    photoIdEnc: bytea('photo_id_enc').notNull(),
    photoIdLast4: text('photo_id_last4').notNull(),
    category: text('category').notNull(),
    feeWaiverClaimed: boolean('fee_waiver_claimed').notNull(),
    districtPrefs: text('district_prefs').array().notNull(),
    postPrefs: text('post_prefs').array().notNull(),
    needsGroundFloor: boolean('needs_ground_floor').notNull().default(false),
    needsScribe: boolean('needs_scribe').notNull().default(false),
    photoVersion: integer('photo_version').notNull().default(1),
    photoKey: text('photo_key').notNull(),
    signatureKey: text('signature_key').notNull(),
    /** From payment's FeePaid / FeeWaived. */
    feeStatus: feeStatus('fee_status').notNull().default('DUE'),
    version: bigint('version', { mode: 'number' }).notNull().default(1),
  },
  (t) => [
    unique('application_exam_candidate').on(t.examId, t.candidateId),
    check('district_prefs_three', sql`cardinality(${t.districtPrefs}) = 3`),
    check('post_prefs_one_to_five', sql`cardinality(${t.postPrefs}) BETWEEN 1 AND 5`),
    // Scribe seats are ground-floor seats (D-03).
    check('scribe_needs_ground_floor', sql`NOT ${t.needsScribe} OR ${t.needsGroundFloor}`),
  ],
);

export const photoVersion = pgTable(
  'photo_version',
  {
    applicationId: uuid('application_id')
      .notNull()
      .references(() => application.id),
    version: integer('version').notNull(),
    objectKey: text('object_key').notNull(),
    sha256: bytea('sha256').notNull(),
    uploadedAt: tz('uploaded_at').notNull(),
    /** The audit of a change (FR-APP-009, Section 5.2): the photo it replaced and who replaced it. Null for v1. */
    previousKey: text('previous_key'),
    changedBy: text('changed_by'),
  },
  (t) => [primaryKey({ columns: [t.applicationId, t.version] })],
);

/**
 * The candidate's seat, projected from allocation's AllocationChanged (newer allocation versions only): its shift sets
 * the photo cutoff (D-08).
 */
export const candidateSeat = pgTable('candidate_seat', {
  candidateId: uuid('candidate_id').primaryKey(),
  examId: text('exam_id').notNull(),
  allocationVersion: integer('allocation_version').notNull(),
  active: boolean('active').notNull(),
  centreShiftId: text('centre_shift_id'),
});

/** When each centre-shift starts, projected from catalog's CentreShiftConfigured (newer versions only). */
export const shiftStart = pgTable('shift_start', {
  centreShiftId: text('centre_shift_id').primaryKey(),
  examId: text('exam_id').notNull(),
  startsAt: tz('starts_at').notNull(),
  version: bigint('version', { mode: 'number' }).notNull(),
});

export const requiredWhen = pgEnum('required_when', [
  'ALWAYS',
  'CATEGORY_CLAIM',
  'ACCESSIBILITY',
  'POST_REQUIRES',
  'CONFIG',
]);

/** Per exam, FR-DOC-001. */
export const documentType = pgTable(
  'document_type',
  {
    examId: text('exam_id').notNull(),
    code: text('code').notNull(),
    requiredWhen: requiredWhen('required_when').notNull(),
    maxBytes: integer('max_bytes').notNull().default(2_097_152),
  },
  (t) => [primaryKey({ columns: [t.examId, t.code] })],
);

export const uploadPurpose = pgEnum('upload_purpose', ['PHOTO', 'SIGNATURE', 'DOCUMENT']);

/**
 * A presigned upload slot. The object key is fixed when the slot is made; the file is verified (size, SHA-256,
 * type by content) when it is attached. The same file again returns the same slot (FR-DOC-005).
 */
export const upload = pgTable(
  'upload',
  {
    id: uuid('id').primaryKey(),
    applicationId: uuid('application_id')
      .notNull()
      .references(() => candidateApplication.applicationId),
    purpose: uploadPurpose('purpose').notNull(),
    /** '' for photo and signature. */
    docType: text('doc_type').notNull(),
    version: integer('version').notNull(),
    objectKey: text('object_key').notNull().unique(),
    contentType: text('content_type').notNull(),
    bytes: integer('bytes').notNull(),
    sha256: bytea('sha256').notNull(),
    createdAt: tz('created_at').notNull(),
    expiresAt: tz('expires_at').notNull(),
    verifiedAt: tz('verified_at'),
  },
  (t) => [
    unique('upload_version').on(t.applicationId, t.purpose, t.docType, t.version),
    unique('upload_same_file').on(t.applicationId, t.purpose, t.docType, t.sha256),
  ],
);

export const docReview = pgEnum('doc_review', ['PENDING_REVIEW', 'ACCEPTED', 'REJECTED']);

export const applicationDocument = pgTable(
  'application_document',
  {
    applicationId: uuid('application_id')
      .notNull()
      .references(() => candidateApplication.applicationId),
    docType: text('doc_type').notNull(),
    version: integer('version').notNull(),
    objectKey: text('object_key').notNull(),
    sha256: bytea('sha256').notNull(),
    contentType: text('content_type').notNull(),
    bytes: integer('bytes').notNull(),
    reviewStatus: docReview('review_status').notNull().default('PENDING_REVIEW'),
    reviewReason: text('review_reason'),
    uploadedAt: tz('uploaded_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.applicationId, t.docType, t.version] }),
    // Same file again = no new version (FR-DOC-005).
    unique('document_same_file').on(t.applicationId, t.docType, t.sha256),
  ],
);

/** Per exam, platform-clock times. */
export const applicationWindow = pgTable(
  'application_window',
  {
    examId: text('exam_id').primaryKey(),
    opensAt: tz('opens_at').notNull(),
    closesAt: tz('closes_at').notNull(),
    correctionClosesAt: tz('correction_closes_at').notNull(),
    photoCutoffHours: integer('photo_cutoff_hours').notNull().default(48),
  },
  (t) => [
    check(
      'window_order',
      sql`${t.opensAt} < ${t.closesAt} AND ${t.closesAt} < ${t.correctionClosesAt}`,
    ),
  ],
);

export const tables = {
  candidateApplication,
  application,
  photoVersion,
  candidateSeat,
  shiftStart,
  documentType,
  upload,
  applicationDocument,
  applicationWindow,
};
