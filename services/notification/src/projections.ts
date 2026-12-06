import { randomUUID } from 'node:crypto';
import type { Clock } from '@ph/platform';
import { NonRetryableError, type Handler, type Tx } from '@ph/platform/events';
import { and, eq, isNull, lt, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { notification, opsAlert, opsAlertSheet, sheetCleared } from './schema.js';

/** The routing keys `notification.events` is bound to (events.md §6). */
export const PROJECTED_EVENTS = [
  'allocation.AllocationChanged.v1',
  'scanning.SheetQuarantined.v1',
  'scanning.SheetQuarantineCleared.v1',
];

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

const sheetQuarantined = z.object({
  hubId: z.string().min(1),
  batchId: z.string().min(1),
  sheetKey: z.string().min(1),
  reason: z.string().min(1),
  objectKey: z.string().min(1),
});

const quarantineCleared = z.object({
  hubId: z.string().min(1),
  batchId: z.string().min(1),
  sheetKey: z.string().min(1),
});

/** The answer sheet and scan an event is about: scanning's aggregate is the sheet, its version the scan number. */
const scanOf = z.object({ id: z.uuid(), version: z.number().int().positive() });

function parse<T>(schema: z.ZodType<T>, type: string, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new NonRetryableError(`bad ${type}: ${parsed.error.message}`);
  return parsed.data;
}

export interface ProjectionDeps {
  readonly clock: Clock;
  readonly logger: Logger;
}

/**
 * Creates candidate notifications and operator alerts from events.
 *
 * Candidates (FR-NOT-001): a changed seat (a relocation after a cancellation, or a seat found by a resolution run) or
 * a withdrawn one notifies the candidate once per exam and allocation version (FR-ALLOC-010); a version older than one
 * already notified is skipped. A base run seat is told with the admit card instead ("allocation and card ready",
 * Scenario 13), so it creates nothing here.
 *
 * Operators (FR-SCAN-005): a quarantined sheet raises its hub and batch's alert; an accepted rescan resolves it.
 */
export const project =
  (deps: ProjectionDeps): Handler =>
  async (envelope, { tx }) => {
    switch (envelope.type) {
      case 'AllocationChanged':
        return seatNotice(deps, tx, envelope.payload);
      case 'SheetQuarantined':
        return quarantined(deps, tx, envelope.aggregate, envelope.payload);
      case 'SheetQuarantineCleared':
        return cleared(deps, tx, envelope.aggregate, envelope.payload);
      default:
        throw new NonRetryableError(`notification does not handle ${envelope.type}`);
    }
  };

async function seatNotice(deps: ProjectionDeps, tx: Tx, payload: unknown): Promise<void> {
  const a = parse(allocationChanged, 'AllocationChanged', payload);
  if (a.reason === 'BASE_RUN') return;
  // A version older than one already told is out of date by the time it arrives: the candidate hears the newest.
  const [newer] = await tx
    .select({ id: notification.id })
    .from(notification)
    .where(
      and(
        eq(notification.candidateId, a.candidateId),
        eq(notification.examId, a.examId),
        sql`(${notification.templateData}->>'allocationVersion')::int > ${a.allocationVersion}`,
      ),
    )
    .limit(1);
  if (newer) return;
  const seated = a.active && !!a.centreShiftId;
  const [created] = await tx
    .insert(notification)
    .values({
      id: `${a.examId}:${a.candidateId}:AllocationChanged:${a.allocationVersion}`,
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
}

/** One sheet's alert events run one at a time, so a quarantine and the rescan that clears it never miss each other. */
const lockSheet = (tx: Tx, sheetId: string) =>
  tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`ops-alert-sheet:${sheetId}`}))`);

/**
 * FR-SCAN-005: a quarantined sheet goes on its hub and batch's alert, which is created on the first one. The same
 * scan delivered again adds nothing (the sheet and scan number are the key). A sheet new to the alert opens it again
 * and clears any acknowledgement.
 */
async function quarantined(
  deps: ProjectionDeps,
  tx: Tx,
  aggregate: unknown,
  payload: unknown,
): Promise<void> {
  const scan = parse(scanOf, 'SheetQuarantined', aggregate);
  const q = parse(sheetQuarantined, 'SheetQuarantined', payload);
  const now = deps.clock.now();
  await lockSheet(tx, scan.id);
  // Creates the alert or locks it: events for one batch are filed one at a time.
  const [alert] = await tx
    .insert(opsAlert)
    .values({
      id: randomUUID(),
      kind: 'SHEET_QUARANTINED',
      hubId: q.hubId,
      batchId: q.batchId,
      status: 'OPEN',
      openedAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [opsAlert.kind, opsAlert.hubId, opsAlert.batchId],
      set: { kind: sql`excluded.kind` },
    })
    .returning({ id: opsAlert.id });
  const [clear] = await tx.select().from(sheetCleared).where(eq(sheetCleared.sheetId, scan.id));
  const alreadyCleared = clear !== undefined && clear.scanNo > scan.version;
  const [added] = await tx
    .insert(opsAlertSheet)
    .values({
      sheetId: scan.id,
      scanNo: scan.version,
      alertId: alert!.id,
      sheetKey: q.sheetKey,
      reason: q.reason,
      objectKey: q.objectKey,
      quarantinedAt: now,
      resolvedAt: alreadyCleared ? clear.clearedAt : null,
    })
    .onConflictDoNothing()
    .returning();
  if (!added) return;
  if (alreadyCleared) {
    await settle(tx, alert!.id, now);
    return;
  }
  await tx
    .update(opsAlert)
    .set({
      status: 'OPEN',
      updatedAt: now,
      resolvedAt: null,
      acknowledgedBy: null,
      acknowledgedAt: null,
    })
    .where(eq(opsAlert.id, alert!.id));
  // The log line is the page until a paging adapter is wired in (operations.md §8).
  deps.logger.error(
    {
      alert: 'SHEET_QUARANTINED',
      alertId: alert!.id,
      hubId: q.hubId,
      batchId: q.batchId,
      sheetKey: q.sheetKey,
      reason: q.reason,
    },
    'ALERT: answer sheet quarantined; ask the hub to rescan it',
  );
}

/** A rescan of a quarantined sheet was accepted: every earlier scan of it is resolved, wherever it was alerted. */
async function cleared(
  deps: ProjectionDeps,
  tx: Tx,
  aggregate: unknown,
  payload: unknown,
): Promise<void> {
  const scan = parse(scanOf, 'SheetQuarantineCleared', aggregate);
  const c = parse(quarantineCleared, 'SheetQuarantineCleared', payload);
  const now = deps.clock.now();
  await lockSheet(tx, scan.id);
  await tx
    .insert(sheetCleared)
    .values({ sheetId: scan.id, scanNo: scan.version, clearedAt: now })
    .onConflictDoUpdate({
      target: sheetCleared.sheetId,
      set: { scanNo: sql`excluded.scan_no`, clearedAt: sql`excluded.cleared_at` },
      setWhere: sql`${sheetCleared.scanNo} < excluded.scan_no`,
    });
  const resolved = await tx
    .update(opsAlertSheet)
    .set({ resolvedAt: now })
    .where(
      and(
        eq(opsAlertSheet.sheetId, scan.id),
        lt(opsAlertSheet.scanNo, scan.version),
        isNull(opsAlertSheet.resolvedAt),
      ),
    )
    .returning({ alertId: opsAlertSheet.alertId });
  // Sorted, so two events never lock the same alerts in opposite orders.
  for (const alertId of [...new Set(resolved.map((r) => r.alertId))].sort()) {
    await settle(tx, alertId, now);
  }
  if (resolved.length) {
    deps.logger.info(
      { sheetId: scan.id, sheetKey: c.sheetKey, hubId: c.hubId, batchId: c.batchId },
      'quarantined sheet rescanned and accepted; alert updated',
    );
  }
}

/**
 * RESOLVED once no sheet on the alert is waiting for a rescan. The alert row is locked before the count: a quarantine
 * filing another sheet on it holds that lock until it commits, so the count then sees its sheet.
 */
async function settle(tx: Tx, alertId: string, now: Date): Promise<void> {
  await tx.select({ id: opsAlert.id }).from(opsAlert).where(eq(opsAlert.id, alertId)).for('update');
  const [open] = await tx
    .select({ sheetId: opsAlertSheet.sheetId })
    .from(opsAlertSheet)
    .where(and(eq(opsAlertSheet.alertId, alertId), isNull(opsAlertSheet.resolvedAt)))
    .limit(1);
  if (open) return;
  await tx
    .update(opsAlert)
    .set({ status: 'RESOLVED', resolvedAt: now, updatedAt: now })
    .where(and(eq(opsAlert.id, alertId), eq(opsAlert.status, 'OPEN')));
}
