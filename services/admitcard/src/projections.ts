import { NonRetryableError, type Envelope, type Handler, type Tx } from '@ph/platform/events';
import { and, eq, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import { reissueCard, type ReissueDeps } from './cards.js';
import { cardCandidate, cardSeat, cardVenue } from './schema.js';

/**
 * The routing keys (`{producer}.{type}.v{major}`) `admitcard.events` is bound to: the printable data, the seat and the
 * venue of every card (events.md §6).
 */
export const PROJECTED_EVENTS = [
  'application.ApplicationSubmitted.v1',
  'application.ApplicationCorrected.v1',
  'application.CandidatePhotoChanged.v1',
  'allocation.AllocationChanged.v1',
  'catalog.CentreShiftConfigured.v1',
];

const applicationSubmitted = z.object({
  applicationId: z.uuid(),
  candidateId: z.uuid(),
  examId: z.string().min(1),
  rollNo: z.string().min(1),
  fullName: z.string().min(1),
  dob: z.string().min(1),
  gender: z.string().min(1),
  guardianName: z.string().min(1),
  photoIdType: z.string().min(1),
  photoIdLast4: z.string().min(1),
  needsGroundFloor: z.boolean(),
  needsScribe: z.boolean(),
  photoKey: z.string().min(1),
  photoVersion: z.number().int().positive(),
  signatureKey: z.string().min(1),
});

const candidatePhotoChanged = z.object({
  candidateId: z.uuid(),
  photoKey: z.string().min(1),
  photoVersion: z.number().int().positive(),
});

const allocationChanged = z.object({
  candidateId: z.uuid(),
  examId: z.string().min(1),
  allocationVersion: z.number().int().positive(),
  centreShiftId: z.string().min(1).optional().nullable(),
  seatKind: z.string().optional().nullable(),
  active: z.boolean(),
});

const centreShiftConfigured = z.object({
  centreShiftId: z.string().min(1),
  examId: z.string().min(1),
  centreCode: z.string().min(1),
  shiftId: z.string().min(1),
  venue: z.object({
    name: z.string(),
    address: z.string(),
    startsAt: z.string(),
    reportingAt: z.string(),
    gateClosesAt: z.string(),
  }),
  version: z.number().int().positive(),
});

function parse<T extends z.ZodType>(schema: T, type: string, payload: unknown): z.output<T> {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) throw new NonRetryableError(`bad ${type}: ${parsed.error.message}`);
  return parsed.data;
}

/**
 * The admitcard projection handler for `admitcard.events`. Each event carries full state; newer versions win. A change
 * to a candidate's photo, seat or printed data then reissues their card if they have one (Scenario 5, `reissueCard`).
 */
export const project =
  (deps: ReissueDeps): Handler =>
  async (envelope, { tx }) => {
    const candidateId = await apply(envelope, tx);
    if (candidateId) await reissueCard(deps, tx, candidateId);
  };

/** Applies one event to the projection; returns the candidate whose card may need a reissue. */
async function apply(envelope: Envelope, tx: Tx): Promise<string | undefined> {
  switch (envelope.type) {
    // Both carry the application's full state; the aggregate version orders them (a correction may arrive first).
    case 'ApplicationSubmitted':
    case 'ApplicationCorrected': {
      const a = parse(applicationSubmitted, envelope.type, envelope.payload);
      const values = {
        candidateId: a.candidateId,
        applicationId: a.applicationId,
        examId: a.examId,
        rollNo: a.rollNo,
        printable: {
          fullName: a.fullName,
          dob: a.dob,
          gender: a.gender,
          guardianName: a.guardianName,
          photoIdType: a.photoIdType,
          photoIdLast4: a.photoIdLast4,
        },
        needsGroundFloor: a.needsGroundFloor || a.needsScribe,
        needsScribe: a.needsScribe,
        photoKey: a.photoKey,
        photoVersion: a.photoVersion,
        signatureKey: a.signatureKey,
        version: envelope.aggregate.version,
      };
      await tx
        .insert(cardCandidate)
        .values(values)
        .onConflictDoUpdate({
          target: cardCandidate.candidateId,
          // A newer photo from CandidatePhotoChanged is kept if the correction carries an older one.
          set: {
            ...values,
            photoKey: sql`CASE WHEN ${cardCandidate.photoVersion} > excluded.photo_version
                               THEN ${cardCandidate.photoKey} ELSE excluded.photo_key END`,
            photoVersion: sql`greatest(${cardCandidate.photoVersion}, excluded.photo_version)`,
          },
          setWhere: sql`${cardCandidate.version} < ${values.version}`,
        });
      return a.candidateId;
    }
    case 'CandidatePhotoChanged': {
      const p = parse(candidatePhotoChanged, envelope.type, envelope.payload);
      const updated = await tx
        .update(cardCandidate)
        .set({ photoKey: p.photoKey, photoVersion: p.photoVersion })
        .where(
          and(
            eq(cardCandidate.candidateId, p.candidateId),
            lt(cardCandidate.photoVersion, p.photoVersion),
          ),
        )
        .returning({ candidateId: cardCandidate.candidateId });
      if (updated.length === 0) {
        const [known] = await tx
          .select({ candidateId: cardCandidate.candidateId })
          .from(cardCandidate)
          .where(eq(cardCandidate.candidateId, p.candidateId));
        // Before the application itself: retry until ApplicationSubmitted has been projected.
        if (!known) throw new Error(`photo change for unknown candidate ${p.candidateId}`);
      }
      return p.candidateId;
    }
    case 'AllocationChanged': {
      const a = parse(allocationChanged, envelope.type, envelope.payload);
      const values = {
        candidateId: a.candidateId,
        examId: a.examId,
        allocationVersion: a.allocationVersion,
        active: a.active && !!a.centreShiftId,
        centreShiftId: a.centreShiftId ?? null,
        seatKind: a.seatKind ?? null,
      };
      await tx
        .insert(cardSeat)
        .values(values)
        .onConflictDoUpdate({
          target: cardSeat.candidateId,
          set: values,
          setWhere: sql`${cardSeat.allocationVersion} < ${values.allocationVersion}`,
        });
      return a.candidateId;
    }
    case 'CentreShiftConfigured': {
      const c = parse(centreShiftConfigured, envelope.type, envelope.payload);
      const values = {
        centreShiftId: c.centreShiftId,
        examId: c.examId,
        centreCode: c.centreCode,
        shiftId: c.shiftId,
        venue: c.venue,
        version: c.version,
      };
      await tx
        .insert(cardVenue)
        .values(values)
        .onConflictDoUpdate({
          target: cardVenue.centreShiftId,
          set: values,
          setWhere: sql`${cardVenue.version} < ${values.version}`,
        });
      return undefined;
    }
    default:
      throw new NonRetryableError(`admitcard does not handle ${envelope.type}`);
  }
}
