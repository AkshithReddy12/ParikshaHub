import { createHash } from 'node:crypto';
import type { Clock, Database } from '@ph/platform';
import {
  NonRetryableError,
  type Handler,
  type NewEvent,
  type Outbox,
  type Tx,
} from '@ph/platform/events';
import { and, eq, inArray } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { CorruptImageError, readSheet } from './omr.js';
import { answerSheet, manifestEntry, sheetResponse, type tables } from './schema.js';
import type { SheetStore } from './storage.js';

export type ScanningDatabase = Database<typeof tables>;

/** The ingest queue (events.md §3). */
export const INGEST_QUEUE = 'scan.ingest';
/** Its retry ladder: 5 s, 30 s, 5 min, then `scan.ingest.dlq`. */
export const INGEST_RETRY_MS = [5_000, 30_000, 300_000];

/**
 * One IngestSheet per scan of a logical sheet: sent once when the sheet is first received (FR-SCAN-004), and once more
 * only when a rescan replaces a quarantined scan (`scanNo` 2, 3…).
 */
export const ingestJob = (sheetId: string, scanNo = 1): NewEvent<{ sheetId: string }> => ({
  type: 'IngestSheet',
  schemaVersion: '1.0',
  aggregate: { type: 'AnswerSheet', id: sheetId, version: scanNo },
  payload: { sheetId },
});

export interface IngestDeps {
  readonly clock: Clock;
  readonly logger: Logger;
  readonly outbox: Outbox;
  readonly store: SheetStore;
  /** Tests: called after the sheet is read and decoded, before anything commits. */
  readonly onDecoded?: (sheetId: string) => Promise<void> | void;
}

const jobBody = z.object({ sheetId: z.uuid() });

/** The ingest-worker's handler for `scan.ingest`. */
export function ingestJobs(deps: IngestDeps): Handler {
  return async (envelope, { tx }) => {
    if (envelope.type !== 'IngestSheet') {
      throw new NonRetryableError(`ingest-worker does not handle ${envelope.type}`);
    }
    const parsed = jobBody.safeParse(envelope.payload);
    if (!parsed.success) throw new NonRetryableError(`bad IngestSheet: ${parsed.error.message}`);
    await ingestSheet(deps, parsed.data.sheetId, tx);
  };
}

/**
 * Ingests one sheet in the job's transaction, which commits before the message is acknowledged. The sheet row is
 * locked and must still be RECEIVED, so a redelivered or duplicate job finds it ACCEPTED (or QUARANTINED) and does
 * nothing: responses are stored and SheetAccepted is emitted exactly once per logical sheet. A worker killed before
 * the commit leaves the sheet RECEIVED, and the redelivery does the whole job again.
 */
export async function ingestSheet(deps: IngestDeps, sheetId: string, tx: Tx): Promise<void> {
  const [sheet] = await tx
    .select()
    .from(answerSheet)
    .where(eq(answerSheet.id, sheetId))
    .for('update');
  if (sheet?.state !== 'RECEIVED') {
    deps.logger.debug({ sheetId, state: sheet?.state }, 'sheet not waiting; job skipped');
    return;
  }
  const bytes = await deps.store.readSheet(sheet.objectKey);
  // Written before the row was committed, so a missing object is a storage fault: retry (then DLQ and an alert).
  if (!bytes) throw new Error(`sheet image ${sheet.objectKey} not found`);
  const now = deps.clock.now();
  // Entries that delivered this sheet follow it; once a rescan is accepted, the entry of the batch whose scan was
  // quarantined is accepted too.
  const entries = (status: 'ACCEPTED' | 'QUARANTINED') =>
    tx
      .update(manifestEntry)
      .set({ status })
      .where(
        and(
          eq(manifestEntry.sheetId, sheetId),
          status === 'ACCEPTED'
            ? inArray(manifestEntry.status, ['RECEIVED', 'QUARANTINED'])
            : eq(manifestEntry.status, 'RECEIVED'),
        ),
      );

  let reading: ReturnType<typeof readSheet> | undefined;
  let corrupt: string | undefined;
  if (!createHash('sha256').update(bytes).digest().equals(sheet.sha256)) {
    corrupt = 'CHECKSUM_MISMATCH';
  } else {
    try {
      reading = readSheet(bytes, { rollNo: sheet.rollNo, serial: sheet.sheetSerial });
    } catch (err) {
      if (!(err instanceof CorruptImageError)) throw err;
      corrupt = `UNDECODABLE: ${err.message}`;
    }
  }
  await deps.onDecoded?.(sheetId);

  if (!reading) {
    // FR-SCAN-005: set aside with the reason; the rest of the batch carries on.
    await tx
      .update(answerSheet)
      .set({ state: 'QUARANTINED', reason: corrupt ?? 'UNDECODABLE', ingestedAt: now })
      .where(eq(answerSheet.id, sheetId));
    await entries('QUARANTINED');
    await deps.outbox.add(tx, {
      type: 'SheetQuarantined',
      schemaVersion: '1.0',
      aggregate: { type: 'AnswerSheet', id: sheetId, version: sheet.scanNo },
      payload: {
        hubId: sheet.hubId,
        batchId: sheet.batchId,
        sheetKey: `${sheet.examId}:${sheet.shiftId}:${sheet.rollNo}:${sheet.sheetSerial}`,
        reason: corrupt,
        objectKey: sheet.objectKey,
      },
    });
    deps.logger.warn(
      { sheetId, hubId: sheet.hubId, batchId: sheet.batchId, reason: corrupt },
      'sheet quarantined',
    );
    return;
  }

  await tx
    .insert(sheetResponse)
    .values(reading.responses.map((marked, i) => ({ sheetId, qNo: i + 1, marked })))
    .onConflictDoNothing();
  await tx
    .update(answerSheet)
    .set({
      state: 'ACCEPTED',
      readable: reading.readable,
      reason: reading.readable ? null : reading.reason,
      ingestedAt: now,
    })
    .where(eq(answerSheet.id, sheetId));
  await entries('ACCEPTED');
  await deps.outbox.add(tx, {
    type: 'SheetAccepted',
    schemaVersion: '1.0',
    aggregate: { type: 'AnswerSheet', id: sheetId, version: sheet.scanNo },
    payload: {
      sheetId,
      examId: sheet.examId,
      shiftId: sheet.shiftId,
      rollNo: sheet.rollNo,
      sheetSerial: sheet.sheetSerial,
      sha256: sheet.sha256.toString('hex'),
      objectKey: sheet.objectKey,
      responses: reading.responses,
      readable: reading.readable,
      ...(reading.readable ? {} : { unreadableReason: reading.reason }),
    },
  });
  // Only a quarantined scan is ever replaced, so a later scan accepted clears the quarantine: its alert resolves.
  if (sheet.scanNo > 1) {
    await deps.outbox.add(tx, {
      type: 'SheetQuarantineCleared',
      schemaVersion: '1.0',
      aggregate: { type: 'AnswerSheet', id: sheetId, version: sheet.scanNo },
      payload: {
        hubId: sheet.hubId,
        batchId: sheet.batchId,
        sheetKey: `${sheet.examId}:${sheet.shiftId}:${sheet.rollNo}:${sheet.sheetSerial}`,
      },
    });
  }
}
