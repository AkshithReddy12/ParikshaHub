import { NonRetryableError, type Handler } from '@ph/platform/events';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { lockShift, scoreOnArrival, type EvaluationDeps } from './evaluation.js';
import { evalCandidate, evalSheet } from './schema.js';
import { QUESTIONS } from './scoring.js';

/** The routing keys `evaluation.events` is bound to (events.md §6). */
export const PROJECTED_EVENTS = [
  'application.ApplicationSubmitted.v1',
  'application.ApplicationCorrected.v1',
  'scanning.SheetAccepted.v1',
];

const application = z.object({
  candidateId: z.uuid(),
  examId: z.string().min(1),
  rollNo: z.string().min(1),
});

const sheetAccepted = z.object({
  sheetId: z.uuid(),
  examId: z.string().min(1),
  shiftId: z.string().min(1),
  rollNo: z.string().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  responses: z.array(z.string().regex(/^(?:|[A-D]{1,4}|\?)$/)).length(QUESTIONS),
  readable: z.boolean(),
});

function parse<T extends z.ZodType>(schema: T, type: string, payload: unknown): z.output<T> {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) throw new NonRetryableError(`bad ${type}: ${parsed.error.message}`);
  return parsed.data;
}

/** The evaluation projection handler for `evaluation.events`. */
export function project(deps: EvaluationDeps): Handler {
  return async (envelope, { tx }) => {
    switch (envelope.type) {
      case 'ApplicationSubmitted':
      case 'ApplicationCorrected': {
        const a = parse(application, envelope.type, envelope.payload);
        const values = { ...a, version: envelope.aggregate.version };
        await tx
          .insert(evalCandidate)
          .values(values)
          .onConflictDoUpdate({
            target: evalCandidate.candidateId,
            set: values,
            setWhere: sql`${evalCandidate.version} < ${values.version}`,
          });
        return;
      }
      case 'SheetAccepted': {
        const s = parse(sheetAccepted, envelope.type, envelope.payload);
        await lockShift(tx, s.examId, s.shiftId);
        const [sheet] = await tx
          .insert(evalSheet)
          .values({
            sheetId: s.sheetId,
            examId: s.examId,
            shiftId: s.shiftId,
            rollNo: s.rollNo,
            sha256: Buffer.from(s.sha256, 'hex'),
            responses: s.responses,
            // Not machine-readable: kept for manual review (Scenario 8), not scored.
            state: s.readable ? 'SCORABLE' : 'NEEDS_REVIEW',
            version: envelope.aggregate.version,
          })
          .onConflictDoNothing()
          .returning();
        if (sheet?.state === 'SCORABLE') await scoreOnArrival(tx, deps, sheet);
        return;
      }
      default:
        throw new NonRetryableError(`evaluation does not project ${envelope.type}`);
    }
  };
}
