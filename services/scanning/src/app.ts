import { createHash, randomUUID } from 'node:crypto';
import {
  HttpError,
  createHttpApp,
  jsonBody,
  requireIdentity,
  type Clock,
  type HealthRegistry,
  type Identity,
} from '@ph/platform';
import type { Outbox } from '@ph/platform/events';
import { and, asc, eq, sql } from 'drizzle-orm';
import express, { type Express, type Request } from 'express';
import type { Logger } from 'pino';
import { z } from 'zod';
import { INGEST_QUEUE, ingestJob, type ScanningDatabase } from './ingest.js';
import {
  answerSheet,
  manifestEntry,
  sheetConflict,
  sheetScanHistory,
  uploadSession,
} from './schema.js';
import { sheetObjectKey, type SheetStore } from './storage.js';

export interface ScanningDeps {
  readonly db: ScanningDatabase['db'];
  readonly clock: Clock;
  readonly logger: Logger;
  readonly identitySecret: string;
  readonly outbox: Outbox;
  readonly store: SheetStore;
  readonly health?: HealthRegistry;
  /** The queue IngestSheet jobs go to (tests use their own). */
  readonly ingestQueue?: string;
  /** Called after a sheet or commit is recorded: the relay sends the job now rather than at its next poll. */
  readonly onRecorded?: () => void;
}

/** Sheets in one batch, at most (a hub batch is a box of sheets, not a whole shift). */
const MAX_MANIFEST = 5_000;
/** One scanned sheet image, at most. */
const MAX_SHEET_BYTES = 10 * 1024 * 1024;

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, 'must be a lowercase hex sha256');
const part = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'letters, digits, - and _ only');
const openBody = z
  .object({
    batchId: part,
    examId: part,
    shiftId: part,
    sheets: z
      .array(z.object({ sheetKey: z.string().max(300), sha256: sha256Hex }))
      .min(1)
      .max(MAX_MANIFEST),
  })
  .superRefine((b, ctx) => {
    const seen = new Set<string>();
    b.sheets.forEach((s, i) => {
      const parts = s.sheetKey.split(':');
      if (
        parts.length !== 4 ||
        parts[0] !== b.examId ||
        parts[1] !== b.shiftId ||
        !parts.every((p) => part.safeParse(p).success)
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['sheets', i, 'sheetKey'],
          message: `must be ${b.examId}:${b.shiftId}:{rollNo}:{serial}`,
        });
      }
      if (seen.has(s.sheetKey)) {
        ctx.addIssue({ code: 'custom', path: ['sheets', i, 'sheetKey'], message: 'listed twice' });
      }
      seen.add(s.sheetKey);
    });
  });
type OpenBody = z.output<typeof openBody>;

/** The manifest's fingerprint: the same batch id must always bring the same sheets and checksums. */
const manifestHash = (b: OpenBody) =>
  createHash('sha256')
    .update(`${b.examId}\n${b.shiftId}\n`)
    .update(
      b.sheets
        .map((s) => `${s.sheetKey} ${s.sha256}\n`)
        .sort()
        .join(''),
    )
    .digest();

type EntryStatus = (typeof manifestEntry.$inferSelect)['status'];
/** HTTP status for a sheet that was already handled (a resend): only a conflict stays a conflict. */
const resendStatus = (status: EntryStatus) => (status === 'CONFLICT' ? 409 : 200);

type Db =
  ScanningDatabase['db'] | Parameters<Parameters<ScanningDatabase['db']['transaction']>[0]>[0];

/**
 * How far a batch really is, by the logical sheets its entries delivered (FR-SCAN-008). A batch is complete only when
 * every entry's sheet is ACCEPTED: an entry still EXPECTED, a sheet not yet ingested (pending), a quarantined sheet,
 * or a conflicting image waiting for review keeps it incomplete. A duplicate entry follows the sheet it duplicated,
 * and a quarantined sheet replaced by a later rescan counts once that rescan is accepted.
 */
async function batchProgress(db: Db, sessionId: string) {
  const rows = await db
    .select({
      sheetKey: manifestEntry.sheetKey,
      status: manifestEntry.status,
      state: answerSheet.state,
      reason: answerSheet.reason,
    })
    .from(manifestEntry)
    .leftJoin(answerSheet, eq(answerSheet.id, manifestEntry.sheetId))
    .where(eq(manifestEntry.sessionId, sessionId));
  const counts = { acceptedCount: 0, pendingCount: 0, quarantinedCount: 0, conflictCount: 0 };
  const problems: { sheetKey: string; problem: 'QUARANTINED' | 'CONFLICT'; reason?: string }[] = [];
  for (const r of rows) {
    if (r.status === 'EXPECTED') continue;
    if (r.status === 'CONFLICT') {
      counts.conflictCount++;
      problems.push({ sheetKey: r.sheetKey, problem: 'CONFLICT' });
    } else if (r.state === 'ACCEPTED') counts.acceptedCount++;
    else if (r.state === 'QUARANTINED') {
      counts.quarantinedCount++;
      problems.push({
        sheetKey: r.sheetKey,
        problem: 'QUARANTINED',
        ...(r.reason ? { reason: r.reason } : {}),
      });
    } else counts.pendingCount++;
  }
  problems.sort((a, b) => a.sheetKey.localeCompare(b.sheetKey));
  return { counts, complete: counts.acceptedCount === rows.length, problems };
}

/** The scanning hub API (openapi.yaml, Scanning hub): sessions with manifests, resumable sheet uploads, commit. */
export function buildScanning(deps: ScanningDeps): Express {
  const { db, clock } = deps;
  const hub = requireIdentity(deps.identitySecret, ['HUB']);
  // The hub is always the one in the session; a hub never sees another hub's sessions.
  const hubOf = (req: Request) => {
    const id = (req.identity as Identity).hubId;
    if (!id) throw new HttpError(403, 'NOT_A_HUB', 'This session has no hub');
    return id;
  };

  const sessionOf = async (req: Request) => {
    const id = z.uuid().safeParse(req.params.sessionId);
    const [session] = id.success
      ? await db.select().from(uploadSession).where(eq(uploadSession.id, id.data))
      : [];
    if (session?.hubId !== hubOf(req)) {
      throw new HttpError(404, 'SESSION_NOT_FOUND', 'No such upload session');
    }
    return session;
  };

  /** What the hub needs to resume: counts by entry status and the sheet keys still missing. */
  const view = async (sessionId: string) => {
    const [session] = await db.select().from(uploadSession).where(eq(uploadSession.id, sessionId));
    const counts = await db
      .select({ status: manifestEntry.status, n: sql<number>`count(*)::int` })
      .from(manifestEntry)
      .where(eq(manifestEntry.sessionId, sessionId))
      .groupBy(manifestEntry.status);
    const missing = await db
      .select({ sheetKey: manifestEntry.sheetKey })
      .from(manifestEntry)
      .where(and(eq(manifestEntry.sessionId, sessionId), eq(manifestEntry.status, 'EXPECTED')))
      .orderBy(asc(manifestEntry.sheetKey));
    const byStatus = Object.fromEntries(counts.map((c) => [c.status, c.n]));
    const progress = await batchProgress(db, sessionId);
    return {
      sessionId,
      hubId: session!.hubId,
      batchId: session!.batchId,
      examId: session!.examId,
      shiftId: session!.shiftId,
      status: session!.status,
      manifestCount: session!.manifestCount,
      ...progress.counts,
      complete: progress.complete,
      counts: byStatus,
      missing: missing.map((m) => m.sheetKey),
      problems: progress.problems,
    };
  };

  return createHttpApp(
    { logger: deps.logger, ...(deps.health ? { health: deps.health } : {}) },
    (app) => {
      // Open a batch's session, or reopen it: the same (hub, batch) is one session, and its manifest cannot change.
      app.post(
        '/hub/sessions',
        hub,
        express.json({ limit: '2mb' }),
        ...jsonBody.slice(1),
        async (req, res) => {
          const body = openBody.parse(req.body);
          const hubId = hubOf(req);
          const hash = manifestHash(body);
          const { sessionId, created } = await db.transaction(async (tx) => {
            const [inserted] = await tx
              .insert(uploadSession)
              .values({
                id: randomUUID(),
                hubId,
                batchId: body.batchId,
                examId: body.examId,
                shiftId: body.shiftId,
                manifestCount: body.sheets.length,
                manifestHash: hash,
                status: 'OPEN',
                openedAt: clock.now(),
              })
              .onConflictDoNothing()
              .returning({ id: uploadSession.id });
            if (inserted) {
              for (let i = 0; i < body.sheets.length; i += 1_000) {
                await tx.insert(manifestEntry).values(
                  body.sheets.slice(i, i + 1_000).map((s) => ({
                    sessionId: inserted.id,
                    sheetKey: s.sheetKey,
                    sha256: Buffer.from(s.sha256, 'hex'),
                    status: 'EXPECTED' as const,
                  })),
                );
              }
              return { sessionId: inserted.id, created: true };
            }
            const [existing] = await tx
              .select()
              .from(uploadSession)
              .where(and(eq(uploadSession.hubId, hubId), eq(uploadSession.batchId, body.batchId)));
            if (!existing!.manifestHash.equals(hash)) {
              throw new HttpError(
                409,
                'MANIFEST_MISMATCH',
                'This batch was opened with a different manifest',
              );
            }
            return { sessionId: existing!.id, created: false };
          });
          res.status(created ? 201 : 200).json(await view(sessionId));
        },
      );

      app.get('/hub/sessions/:sessionId', hub, async (req, res) => {
        res.json(await view((await sessionOf(req)).id));
      });

      // One sheet image. Idempotent: a resend of an accepted sheet is a no-op, never a second sheet or job.
      app.put(
        '/hub/sessions/:sessionId/sheets/:sheetKey',
        hub,
        express.raw({ type: () => true, limit: MAX_SHEET_BYTES }),
        ...jsonBody.slice(1),
        async (req, res) => {
          const session = await sessionOf(req);
          const sheetKey = String(req.params.sheetKey);
          const [entry] = await db
            .select()
            .from(manifestEntry)
            .where(
              and(eq(manifestEntry.sessionId, session.id), eq(manifestEntry.sheetKey, sheetKey)),
            );
          if (!entry) throw new HttpError(422, 'NOT_IN_MANIFEST', 'This sheet is not in the batch');
          const bytes = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
          const sha = createHash('sha256').update(bytes).digest();
          const declared = req.get('x-content-sha256')?.toLowerCase();
          if (declared !== sha.toString('hex') || !sha.equals(entry.sha256)) {
            throw new HttpError(
              422,
              'CHECKSUM_MISMATCH',
              'The sheet does not match its checksum; send it again',
            );
          }
          if (entry.status !== 'EXPECTED') {
            res
              .status(resendStatus(entry.status))
              .json({ sheetKey, status: entry.status, sheetId: entry.sheetId });
            return;
          }

          const [examId, shiftId, rollNo, serial] = sheetKey.split(':') as [
            string,
            string,
            string,
            string,
          ];
          const objectKey = sheetObjectKey(
            { examId, shiftId, rollNo, serial },
            sha.toString('hex'),
          );
          // A sheet already in with these exact bytes (a duplicate batch) needs no second write. Otherwise write the
          // image first: the key holds the checksum, so writing it again (a retry, a race) writes the same bytes.
          const [known] = await db
            .select({ sha256: answerSheet.sha256 })
            .from(answerSheet)
            .where(
              and(
                eq(answerSheet.examId, examId),
                eq(answerSheet.shiftId, shiftId),
                eq(answerSheet.rollNo, rollNo),
                eq(answerSheet.sheetSerial, serial),
              ),
            );
          if (!known?.sha256.equals(sha)) await deps.store.putSheet(objectKey, bytes);

          const result = await db.transaction(async (tx) => {
            const [locked] = await tx
              .select()
              .from(manifestEntry)
              .where(
                and(eq(manifestEntry.sessionId, session.id), eq(manifestEntry.sheetKey, sheetKey)),
              )
              .for('update');
            if (locked!.status !== 'EXPECTED') {
              return {
                code: resendStatus(locked!.status),
                status: locked!.status,
                sheetId: locked!.sheetId,
              };
            }
            const now = clock.now();
            const id = randomUUID();
            // Invariant 4: the unique logical sheet key decides whether this is a new sheet.
            const [created] = await tx
              .insert(answerSheet)
              .values({
                id,
                examId,
                shiftId,
                rollNo,
                sheetSerial: serial,
                sha256: sha,
                objectKey,
                hubId: session.hubId,
                batchId: session.batchId,
                state: 'RECEIVED',
                uploadedAt: now,
              })
              .onConflictDoNothing()
              .returning({ id: answerSheet.id });
            let status: EntryStatus;
            let sheetId: string;
            if (created) {
              status = 'RECEIVED';
              sheetId = created.id;
              await deps.outbox.addJob(tx, deps.ingestQueue ?? INGEST_QUEUE, ingestJob(sheetId));
            } else {
              const [existing] = await tx
                .select()
                .from(answerSheet)
                .where(
                  and(
                    eq(answerSheet.examId, examId),
                    eq(answerSheet.shiftId, shiftId),
                    eq(answerSheet.rollNo, rollNo),
                    eq(answerSheet.sheetSerial, serial),
                  ),
                )
                .for('update');
              sheetId = existing!.id;
              if (existing!.sha256.equals(sha)) {
                status = 'DUPLICATE';
              } else if (existing!.state === 'QUARANTINED') {
                // A rescan of a sheet whose image was corrupt replaces it: the old scan goes to the history, the
                // sheet is ingested again (one more job, for this scan). Nothing was read from the old scan.
                status = 'RECEIVED';
                await tx.insert(sheetScanHistory).values({
                  sheetId,
                  scanNo: existing!.scanNo,
                  sha256: existing!.sha256,
                  objectKey: existing!.objectKey,
                  hubId: existing!.hubId,
                  batchId: existing!.batchId,
                  state: existing!.state,
                  reason: existing!.reason,
                  uploadedAt: existing!.uploadedAt,
                  replacedAt: now,
                });
                const scanNo = existing!.scanNo + 1;
                await tx
                  .update(answerSheet)
                  .set({
                    sha256: sha,
                    objectKey,
                    hubId: session.hubId,
                    batchId: session.batchId,
                    state: 'RECEIVED',
                    scanNo,
                    uploadedAt: now,
                    ingestedAt: null,
                    readable: null,
                    reason: null,
                  })
                  .where(eq(answerSheet.id, sheetId));
                await deps.outbox.addJob(
                  tx,
                  deps.ingestQueue ?? INGEST_QUEUE,
                  ingestJob(sheetId, scanNo),
                );
              } else {
                // Same sheet, another scan: kept for review, never overwrites the first (FR-SCAN-003).
                status = 'CONFLICT';
                const [recorded] = await tx
                  .insert(sheetConflict)
                  .values({
                    sheetId,
                    otherSha256: sha,
                    otherObjectKey: objectKey,
                    hubId: session.hubId,
                    batchId: session.batchId,
                    at: now,
                  })
                  .onConflictDoNothing()
                  .returning({ sheetId: sheetConflict.sheetId });
                if (recorded) {
                  await deps.outbox.add(tx, {
                    type: 'SheetFlagged',
                    schemaVersion: '1.0',
                    aggregate: {
                      type: 'SheetConflict',
                      id: `${sheetId}:${sha.toString('hex')}`,
                      version: 1,
                    },
                    payload: {
                      examId,
                      shiftId,
                      rollNo,
                      sheetId,
                      flag: 'CHECKSUM_CONFLICT',
                      detail: `hub ${session.hubId} batch ${session.batchId} sent ${sheetKey} with another image`,
                    },
                  });
                }
              }
            }
            await tx
              .update(manifestEntry)
              .set({ status, sheetId, receivedAt: now })
              .where(
                and(eq(manifestEntry.sessionId, session.id), eq(manifestEntry.sheetKey, sheetKey)),
              );
            return { code: status === 'RECEIVED' ? 201 : resendStatus(status), status, sheetId };
          });
          deps.onRecorded?.();
          res
            .status(result.code)
            .json({ sheetKey, status: result.status, sheetId: result.sheetId });
        },
      );

      // A batch is complete when no manifest entry is still waiting for its sheet (FR-SCAN-008).
      app.post('/hub/sessions/:sessionId/commit', hub, async (req, res) => {
        const session = await sessionOf(req);
        const committed = await db.transaction(async (tx) => {
          const [locked] = await tx
            .select()
            .from(uploadSession)
            .where(eq(uploadSession.id, session.id))
            .for('update');
          const [waiting] = await tx
            .select({ n: sql<number>`count(*)::int` })
            .from(manifestEntry)
            .where(
              and(eq(manifestEntry.sessionId, session.id), eq(manifestEntry.status, 'EXPECTED')),
            );
          if (waiting!.n > 0) return false;
          if (locked!.status === 'OPEN') {
            await tx
              .update(uploadSession)
              .set({ status: 'COMMITTED', committedAt: clock.now() })
              .where(eq(uploadSession.id, session.id));
            const progress = await batchProgress(tx, session.id);
            await deps.outbox.add(tx, {
              type: 'BatchCommitted',
              schemaVersion: '1.0',
              aggregate: { type: 'UploadSession', id: session.id, version: 1 },
              payload: {
                hubId: session.hubId,
                batchId: session.batchId,
                sessionId: session.id,
                manifestCount: session.manifestCount,
                // At commit: provisional, the ingest worker may still accept or quarantine the pending sheets.
                ...progress.counts,
                complete: progress.complete,
              },
            });
          }
          return true;
        });
        deps.onRecorded?.();
        const body = await view(session.id);
        if (!committed) {
          res.status(409).json({
            error: {
              code: 'SHEETS_MISSING',
              message: `${body.missing.length} sheets still missing`,
            },
            ...body,
          });
          return;
        }
        res.json(body);
      });
    },
  );
}
