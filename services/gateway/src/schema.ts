import { ROLES } from '@ph/platform';
import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  customType,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });

export const role = pgEnum('role', ROLES);

/** Logins (data-model.md §1). Candidates are linked to their candidate id; scoped roles to their scope. */
export const appUser = pgTable(
  'app_user',
  {
    id: uuid('id').primaryKey(),
    username: text('username').notNull().unique(),
    passwordHash: text('password_hash').notNull(),
    role: role('role').notNull(),
    candidateId: uuid('candidate_id'),
    departmentId: text('department_id'),
    hubId: text('hub_id'),
    centreShiftId: text('centre_shift_id'),
    disabled: boolean('disabled').notNull().default(false),
  },
  (t) => [
    check('candidate_has_id', sql`(${t.role} = 'CANDIDATE') = (${t.candidateId} IS NOT NULL)`),
  ],
);

/** Sessions: the token is a random 256-bit value handed to the client once; only its SHA-256 is stored. */
export const session = pgTable('session', {
  id: uuid('id').primaryKey(),
  tokenHash: bytea('token_hash').notNull().unique(),
  userId: uuid('user_id')
    .notNull()
    .references(() => appUser.id),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});

export const tables = { appUser, session };
