import { NonRetryableError, type Handler } from '@ph/platform/events';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { allocCandidate, allocProximity, allocSettledFee, seatCounter } from './schema.js';

/**
 * What allocation copies from other services' events (data-model.md §14). It never reads their databases.
 * Each handler runs in the consumer's transaction, with inbox dedup.
 */

const submitted = z.object({
  applicationId: z.uuid(),
  candidateId: z.uuid(),
  examId: z.string().min(1),
  submittedAt: z.iso.datetime({ offset: true }),
  districtPrefs: z.array(z.string().min(1)).length(3),
  needsGroundFloor: z.boolean(),
  needsScribe: z.boolean(),
});

const feeSettled = z.object({ sourceId: z.string(), kind: z.string().optional() });

const centreShiftConfigured = z.object({
  centreShiftId: z.string().min(1),
  examId: z.string().min(1),
  centreCode: z.string().min(1),
  districtCode: z.string().min(1),
  shiftId: z.string().min(1),
  generalSeats: z.number().int().min(0),
  groundFloorSeats: z.number().int().min(0),
  scribeSlots: z.number().int().min(0),
  status: z.enum(['ACTIVE', 'CANCELLED']),
  version: z.number().int().min(1),
});

const proximityPublished = z.object({
  version: z.number().int().min(1),
  policy: z.record(z.string(), z.array(z.string())),
});

function parse<T>(schema: z.ZodType<T>, type: string, payload: unknown): T {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) throw new NonRetryableError(`bad ${type}: ${parsed.error.message}`);
  return parsed.data;
}

/** The routing keys `allocation.events` is bound to. */
export const PROJECTED_EVENTS = [
  'application.ApplicationSubmitted.v1',
  'payment.FeePaid.v1',
  'payment.FeeWaived.v1',
  'catalog.CentreShiftConfigured.v1',
  'catalog.ProximityPolicyPublished.v1',
];

export const project: Handler = async (envelope, { tx }) => {
  switch (envelope.type) {
    case 'ApplicationSubmitted': {
      const a = parse(submitted, envelope.type, envelope.payload);
      const early = await tx
        .delete(allocSettledFee)
        .where(eq(allocSettledFee.applicationId, a.applicationId))
        .returning();
      await tx
        .insert(allocCandidate)
        .values({
          candidateId: a.candidateId,
          applicationId: a.applicationId,
          examId: a.examId,
          submittedAt: new Date(a.submittedAt),
          districtPrefs: a.districtPrefs,
          needsGroundFloor: a.needsGroundFloor || a.needsScribe,
          needsScribe: a.needsScribe,
          feeSettled: early.length > 0,
        })
        .onConflictDoNothing();
      return;
    }
    case 'FeePaid':
    case 'FeeWaived': {
      const fee = parse(feeSettled, envelope.type, envelope.payload);
      // Objection fees are not exam fees (FeeWaived is only ever for the exam fee).
      if (fee.kind !== undefined && fee.kind !== 'EXAM_FEE') return;
      const updated = await tx
        .update(allocCandidate)
        .set({ feeSettled: true })
        .where(eq(allocCandidate.applicationId, fee.sourceId))
        .returning({ id: allocCandidate.candidateId });
      if (updated.length === 0 && z.uuid().safeParse(fee.sourceId).success) {
        await tx
          .insert(allocSettledFee)
          .values({ applicationId: fee.sourceId })
          .onConflictDoNothing();
      }
      return;
    }
    case 'CentreShiftConfigured': {
      const c = parse(centreShiftConfigured, envelope.type, envelope.payload);
      const values = {
        centreShiftId: c.centreShiftId,
        examId: c.examId,
        districtCode: c.districtCode,
        centreCode: c.centreCode,
        shiftId: c.shiftId,
        status: c.status,
        capGeneral: c.generalSeats,
        capGroundFloor: c.groundFloorSeats,
        capScribe: c.scribeSlots,
        configVersion: c.version,
      };
      // Full state: apply only a newer version. A capacity cut below seats already claimed fails the seat checks
      // (invariant 2 holds) and the event goes to the DLQ for an operator.
      await tx
        .insert(seatCounter)
        .values(values)
        .onConflictDoUpdate({
          target: seatCounter.centreShiftId,
          set: {
            examId: values.examId,
            districtCode: values.districtCode,
            centreCode: values.centreCode,
            shiftId: values.shiftId,
            status: values.status,
            capGeneral: values.capGeneral,
            capGroundFloor: values.capGroundFloor,
            capScribe: values.capScribe,
            configVersion: values.configVersion,
          },
          setWhere: sql`${seatCounter.configVersion} < ${values.configVersion}`,
        });
      return;
    }
    case 'ProximityPolicyPublished': {
      const p = parse(proximityPublished, envelope.type, envelope.payload);
      const rows = Object.entries(p.policy).map(([districtCode, nearby]) => ({
        version: p.version,
        districtCode,
        nearby,
      }));
      if (rows.length) await tx.insert(allocProximity).values(rows).onConflictDoNothing();
      return;
    }
    default:
      throw new NonRetryableError(`allocation does not handle ${envelope.type}`);
  }
};
