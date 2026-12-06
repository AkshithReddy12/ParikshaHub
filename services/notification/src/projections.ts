import type { Clock } from '@ph/platform';
import { NonRetryableError, type Handler } from '@ph/platform/events';
import type { Logger } from 'pino';
import { z } from 'zod';
import { notification } from './schema.js';

/** The routing keys `notification.events` is bound to (events.md §6). */
export const PROJECTED_EVENTS = ['allocation.AllocationChanged.v1'];

const allocationChanged = z.object({
  candidateId: z.uuid(),
  examId: z.string().min(1),
  allocationVersion: z.number().int().positive(),
  runId: z.uuid().optional(),
  centreShiftId: z.string().min(1).optional().nullable(),
  seatKind: z.string().optional().nullable(),
  active: z.boolean(),
  reason: z.string().optional(),
});

export interface ProjectionDeps {
  readonly clock: Clock;
  readonly logger: Logger;
}

/**
 * Creates notifications from events (FR-NOT-001). A changed seat (a relocation after a cancellation, or a seat found
 * by a resolution run) or a withdrawn one notifies the candidate once per allocation version (FR-ALLOC-010). A base
 * run seat is told with the admit card instead ("allocation and card ready", Scenario 13), so it creates nothing here.
 */
export const project =
  (deps: ProjectionDeps): Handler =>
  async (envelope, { tx }) => {
    if (envelope.type !== 'AllocationChanged') {
      throw new NonRetryableError(`notification does not handle ${envelope.type}`);
    }
    const parsed = allocationChanged.safeParse(envelope.payload);
    if (!parsed.success) {
      throw new NonRetryableError(`bad ${envelope.type}: ${parsed.error.message}`);
    }
    const a = parsed.data;
    if (a.reason === 'BASE_RUN') return;
    const seated = a.active && !!a.centreShiftId;
    const [created] = await tx
      .insert(notification)
      .values({
        id: `${a.candidateId}:AllocationChanged:${a.allocationVersion}`,
        candidateId: a.candidateId,
        examId: a.examId,
        type: seated ? 'SEAT_CHANGED' : 'SEAT_WITHDRAWN',
        sourceVersion: String(a.allocationVersion),
        templateData: {
          allocationVersion: a.allocationVersion,
          reason: a.reason ?? null,
          ...(seated ? { centreShiftId: a.centreShiftId, seatKind: a.seatKind ?? null } : {}),
        },
        createdAt: deps.clock.now(),
      })
      .onConflictDoNothing()
      .returning();
    // The log sink stands in for the WhatsApp and SMS adapters: no mobile number is read or written.
    if (created) {
      deps.logger.info(
        { notificationId: created.id, type: created.type, channel: created.channel },
        'notification sent to the log sink',
      );
    }
  };
