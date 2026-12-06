import { NonRetryableError, type Handler } from '@ph/platform/events';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { applyFeeStatus } from './app.js';
import { candidateSeat, shiftStart } from './schema.js';

/** The routing keys `application.events` is bound to (events.md §6). */
export const PROJECTED_EVENTS = [
  'payment.FeePaid.v1',
  'payment.FeeWaived.v1',
  'allocation.AllocationChanged.v1',
  'catalog.CentreShiftConfigured.v1',
];

const allocationChanged = z.object({
  candidateId: z.uuid(),
  examId: z.string().min(1),
  allocationVersion: z.number().int().positive(),
  centreShiftId: z.string().min(1).optional().nullable(),
  active: z.boolean(),
});

const centreShiftConfigured = z.object({
  centreShiftId: z.string().min(1),
  examId: z.string().min(1),
  venue: z.object({ startsAt: z.iso.datetime({ offset: true }) }),
  version: z.number().int().positive(),
});

function parse<T extends z.ZodType>(schema: T, type: string, payload: unknown): z.output<T> {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) throw new NonRetryableError(`bad ${type}: ${parsed.error.message}`);
  return parsed.data;
}

const paid = applyFeeStatus('PAID');
const waived = applyFeeStatus('WAIVED');

/**
 * The application service's handler for `application.events`: fee status from payment, and the seat and shift start
 * that set the photo cutoff (D-08). Both projections carry full state; newer versions win.
 */
export const project: Handler = async (envelope, context) => {
  const { tx } = context;
  switch (envelope.type) {
    case 'FeePaid':
      return paid(envelope, context);
    case 'FeeWaived':
      return waived(envelope, context);
    case 'AllocationChanged': {
      const a = parse(allocationChanged, envelope.type, envelope.payload);
      const values = {
        candidateId: a.candidateId,
        examId: a.examId,
        allocationVersion: a.allocationVersion,
        active: a.active && !!a.centreShiftId,
        centreShiftId: a.centreShiftId ?? null,
      };
      await tx
        .insert(candidateSeat)
        .values(values)
        .onConflictDoUpdate({
          target: candidateSeat.candidateId,
          set: values,
          setWhere: sql`${candidateSeat.allocationVersion} < ${values.allocationVersion}`,
        });
      return;
    }
    case 'CentreShiftConfigured': {
      const c = parse(centreShiftConfigured, envelope.type, envelope.payload);
      const values = {
        centreShiftId: c.centreShiftId,
        examId: c.examId,
        startsAt: new Date(c.venue.startsAt),
        version: c.version,
      };
      await tx
        .insert(shiftStart)
        .values(values)
        .onConflictDoUpdate({
          target: shiftStart.centreShiftId,
          set: values,
          setWhere: sql`${shiftStart.version} < ${values.version}`,
        });
      return;
    }
    default:
      throw new NonRetryableError(`application does not handle ${envelope.type}`);
  }
};
