import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  check,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
} from 'drizzle-orm/pg-core';

const tz = (name: string) => timestamp(name, { withTimezone: true });

/** data-model.md §3. */
export const exam = pgTable('exam', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  timezone: text('timezone').notNull().default('Asia/Kolkata'),
  feePaise: bigint('fee_paise', { mode: 'number' }).notNull().default(50_000),
  objectionFeePaise: bigint('objection_fee_paise', { mode: 'number' }).notNull().default(10_000),
});

export const district = pgTable('district', {
  code: text('code').primaryKey(),
  name: text('name').notNull(),
});

/** Versioned and immutable once published (FR-CENT-005). `nearby` is ordered. */
export const proximityPolicy = pgTable(
  'proximity_policy',
  {
    version: integer('version').notNull(),
    districtCode: text('district_code')
      .notNull()
      .references(() => district.code),
    nearby: text('nearby').array().notNull(),
  },
  (t) => [primaryKey({ columns: [t.version, t.districtCode] })],
);

export const centre = pgTable('centre', {
  /** Allocation tries centres in code order within a district. */
  code: text('code').primaryKey(),
  districtCode: text('district_code')
    .notNull()
    .references(() => district.code),
  name: text('name').notNull(),
  address: text('address').notNull(),
  version: bigint('version', { mode: 'number' }).notNull().default(1),
});

export const shift = pgTable('shift', {
  /** 'S1', 'S2', 'S3': allocation tries shifts in id order. */
  id: text('id').primaryKey(),
  examId: text('exam_id')
    .notNull()
    .references(() => exam.id),
  startsAt: tz('starts_at').notNull(),
  reportingAt: tz('reporting_at').notNull(),
  gateClosesAt: tz('gate_closes_at').notNull(),
  /** A different paper per shift. */
  paperId: text('paper_id').notNull().unique(),
});

export const centreShiftStatus = pgEnum('centre_shift_status', ['ACTIVE', 'CANCELLED']);

export const centreShift = pgTable(
  'centre_shift',
  {
    /** '{centre}:{shift}' */
    id: text('id').primaryKey(),
    centreCode: text('centre_code')
      .notNull()
      .references(() => centre.code),
    shiftId: text('shift_id')
      .notNull()
      .references(() => shift.id),
    generalSeats: integer('general_seats').notNull(),
    groundFloorSeats: integer('ground_floor_seats').notNull(),
    scribeSlots: integer('scribe_slots').notNull(),
    status: centreShiftStatus('status').notNull().default('ACTIVE'),
    version: bigint('version', { mode: 'number' }).notNull().default(1),
  },
  (t) => [
    unique('centre_shift_centre_shift').on(t.centreCode, t.shiftId),
    check('general_seats_non_negative', sql`${t.generalSeats} >= 0`),
    check('ground_floor_seats_non_negative', sql`${t.groundFloorSeats} >= 0`),
    // Scribe slots are ground-floor seats (D-03).
    check(
      'scribe_slots_within_ground_floor',
      sql`${t.scribeSlots} >= 0 AND ${t.scribeSlots} <= ${t.groundFloorSeats}`,
    ),
  ],
);

/** Every configuration change: who, what, which version, the new state (FR-CENT-004). Append-only. */
export const configChange = pgTable('config_change', {
  seq: bigserial('seq', { mode: 'number' }).primaryKey(),
  actor: text('actor').notNull(),
  entity: text('entity').notNull(),
  entityId: text('entity_id').notNull(),
  version: bigint('version', { mode: 'number' }).notNull(),
  body: jsonb('body').notNull(),
  at: tz('at').notNull(),
});

export const tables = { exam, district, proximityPolicy, centre, shift, centreShift, configChange };
