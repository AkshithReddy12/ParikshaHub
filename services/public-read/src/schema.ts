import {
  customType,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });

export const qrStatus = pgEnum('qr_status', ['VALID', 'SUPERSEDED', 'WITHDRAWN']);

/**
 * One row per admit-card QR token (data-model.md §11), keyed by the token's sha256: the token itself is never stored.
 * Only the FR-CARD-010 fields are kept, so this database holds no photo, date of birth or ID details (D-07). Redis
 * caches the answer for a few seconds; this table is the source the cache is refilled from.
 */
export const rmQr = pgTable(
  'rm_qr',
  {
    tokenHash: bytea('token_hash').primaryKey(),
    candidateId: uuid('candidate_id').notNull(),
    cardVersion: integer('card_version').notNull(),
    /** Invalid is final: once SUPERSEDED or WITHDRAWN, a token never becomes VALID again. */
    status: qrStatus('status').notNull(),
    /** Null until AdmitCardReady arrives (an invalidation may come first, or for a card never drawn). */
    maskedName: text('masked_name'),
    centre: text('centre'),
    shift: text('shift'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => [index('rm_qr_candidate').on(t.candidateId, t.cardVersion)],
);

export const tables = { rmQr };
