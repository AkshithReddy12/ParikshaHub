import type { Clock } from '@ph/platform';
import { NonRetryableError, type Handler } from '@ph/platform/events';
import { and, eq, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { QrCache } from './cache.js';
import { rmQr } from './schema.js';

/** The routing keys `public-read.events` is bound to (events.md §6). */
export const PROJECTED_EVENTS = [
  'admitcard.AdmitCardReady.v1',
  'admitcard.AdmitCardInvalidated.v1',
];

const hex = z.string().regex(/^[0-9a-f]{64}$/);

/** Only the FR-CARD-010 fields are read from the event; anything else in it is ignored. */
const admitCardReady = z.object({
  candidateId: z.uuid(),
  cardVersion: z.number().int().positive(),
  qrTokenHash: hex,
  maskedName: z.string().min(1).max(20),
  centreName: z.string().min(1),
  shiftId: z.string().min(1),
});

const admitCardInvalidated = z.object({
  candidateId: z.uuid(),
  cardVersion: z.number().int().positive(),
  qrTokenHash: hex,
  reason: z.enum(['SUPERSEDED', 'WITHDRAWN']),
});

function parse<T extends z.ZodType>(schema: T, type: string, payload: unknown): z.output<T> {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) throw new NonRetryableError(`bad ${type}: ${parsed.error.message}`);
  return parsed.data;
}

export interface ProjectionDeps {
  readonly clock: Clock;
  readonly cache: QrCache;
}

/**
 * The QR read model (FR-CARD-007, FR-CARD-010). Ready inserts a VALID token (an earlier invalidation of the same token
 * wins: invalid is final) and marks the candidate's older tokens SUPERSEDED, in case their invalidation is late or lost.
 * Invalidated marks the token invalid, even before its Ready arrives. Duplicates and any order give the same rows. The
 * changed tokens are dropped from the cache, so a check sees the change at once (else within the cache TTL).
 */
export const project =
  (deps: ProjectionDeps): Handler =>
  async (envelope, { tx }) => {
    const now = deps.clock.now();
    switch (envelope.type) {
      case 'AdmitCardReady': {
        const r = parse(admitCardReady, envelope.type, envelope.payload);
        const details = { maskedName: r.maskedName, centre: r.centreName, shift: r.shiftId };
        await tx
          .insert(rmQr)
          .values({
            tokenHash: Buffer.from(r.qrTokenHash, 'hex'),
            candidateId: r.candidateId,
            cardVersion: r.cardVersion,
            status: 'VALID',
            ...details,
            updatedAt: now,
          })
          .onConflictDoUpdate({ target: rmQr.tokenHash, set: { ...details, updatedAt: now } });
        const older = await tx
          .update(rmQr)
          .set({ status: 'SUPERSEDED', updatedAt: now })
          .where(
            and(
              eq(rmQr.candidateId, r.candidateId),
              lt(rmQr.cardVersion, r.cardVersion),
              eq(rmQr.status, 'VALID'),
            ),
          )
          .returning({ tokenHash: rmQr.tokenHash });
        await deps.cache.forget([r.qrTokenHash, ...older.map((o) => o.tokenHash.toString('hex'))]);
        return;
      }
      case 'AdmitCardInvalidated': {
        const i = parse(admitCardInvalidated, envelope.type, envelope.payload);
        await tx
          .insert(rmQr)
          .values({
            tokenHash: Buffer.from(i.qrTokenHash, 'hex'),
            candidateId: i.candidateId,
            cardVersion: i.cardVersion,
            status: i.reason,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: rmQr.tokenHash,
            set: { status: sql`excluded.status`, updatedAt: now },
          });
        await deps.cache.forget([i.qrTokenHash]);
        return;
      }
      default:
        throw new NonRetryableError(`public-read does not handle ${envelope.type}`);
    }
  };
