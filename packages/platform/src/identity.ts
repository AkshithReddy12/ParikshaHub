import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { systemClock, type Clock } from './clock.js';

/** Roles (data-model.md §1). */
export const ROLES = [
  'CANDIDATE',
  'BOARD_ADMIN',
  'CONTROLLER',
  'FINANCE',
  'SUBJECT_EXPERT',
  'EVALUATOR',
  'HELPDESK',
  'INVIGILATOR',
  'DEPARTMENT',
  'HUB',
] as const;
export type Role = (typeof ROLES)[number];

/** Who is calling, as established by the gateway. Services trust only this, never IDs from the URL or body. */
export const identitySchema = z.object({
  userId: z.uuid(),
  role: z.enum(ROLES),
  candidateId: z.uuid().optional(),
  departmentId: z.string().optional(),
  hubId: z.string().optional(),
  centreShiftId: z.string().optional(),
  /** Signing time, Unix ms. */
  iat: z.number().int(),
});
export type Identity = z.infer<typeof identitySchema>;

export const IDENTITY_HEADER = 'x-ph-identity';
export const IDENTITY_SIGNATURE_HEADER = 'x-ph-identity-sig';
/** A signed identity older than this is refused, so a captured header cannot be replayed later. */
const MAX_AGE_MS = 60_000;

const sign = (secret: string, payload: string): string =>
  createHmac('sha256', secret).update(payload).digest('base64url');

/** Gateway side: the two headers to send upstream. */
export function signIdentity(
  identity: Omit<Identity, 'iat'>,
  secret: string,
  clock: Clock = systemClock,
): Record<string, string> {
  const payload = Buffer.from(JSON.stringify({ ...identity, iat: clock.nowMs() })).toString(
    'base64url',
  );
  return { [IDENTITY_HEADER]: payload, [IDENTITY_SIGNATURE_HEADER]: sign(secret, payload) };
}

/** Service side: the caller's identity if the headers are present, correctly signed and fresh; otherwise undefined. */
export function verifyIdentity(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  secret: string,
  clock: Clock = systemClock,
): Identity | undefined {
  const payload = headers[IDENTITY_HEADER];
  const signature = headers[IDENTITY_SIGNATURE_HEADER];
  if (typeof payload !== 'string' || typeof signature !== 'string') return undefined;
  const expected = Buffer.from(sign(secret, payload));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return undefined;
  try {
    const identity = identitySchema.parse(
      JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')),
    );
    const age = clock.nowMs() - identity.iat;
    return age >= -5_000 && age <= MAX_AGE_MS ? identity : undefined;
  } catch {
    return undefined;
  }
}
