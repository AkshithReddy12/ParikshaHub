import { NonRetryableError, type Handler } from '@ph/platform/events';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { cardCandidate, cardSeat, cardVenue } from './schema.js';

/**
 * The routing keys (`{producer}.{type}.v{major}`) `admitcard.events` is bound to: the printable data, the seat and the
 * venue of every card (events.md §6).
 */
export const PROJECTED_EVENTS = [
  'application.ApplicationSubmitted.v1',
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

/** The admitcard projection handler for `admitcard.events`. Each event carries full state; newer versions win. */
export const project: Handler = async (envelope, { tx }) => {
  switch (envelope.type) {
    case 'ApplicationSubmitted': {
      const a = parse(applicationSubmitted, envelope.type, envelope.payload);
      await tx
        .insert(cardCandidate)
        .values({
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
        })
        .onConflictDoNothing();
      return;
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
      return;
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
      return;
    }
    default:
      throw new NonRetryableError(`admitcard does not handle ${envelope.type}`);
  }
};
