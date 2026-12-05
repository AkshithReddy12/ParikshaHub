import { randomUUID } from 'node:crypto';
import {
  HttpError,
  createHttpApp,
  idempotent,
  jsonBody,
  notFound,
  requireIdempotencyKey,
  requireIdentity,
  type Clock,
  type HealthRegistry,
  type Identity,
} from '@ph/platform';
import type { Outbox, Tx } from '@ph/platform/events';
import { and, asc, desc, eq, gt, inArray, isNull, ne, sql } from 'drizzle-orm';
import type { Express, Request } from 'express';
import type { Logger } from 'pino';
import { z } from 'zod';
import { ALGORITHM_VERSION, RESOLVE_VERSION } from './allocate.js';
import {
  QUEUES,
  ROLLBACKABLE,
  nextRunNo,
  publishJob,
  rollBackRun,
  runJob,
  type AllocationDatabase,
  type RunRow,
} from './runs.js';
import {
  allocCandidate,
  allocationException,
  allocationRun,
  allocationSnapshot,
  seatCounter,
} from './schema.js';

export interface AllocationDeps {
  readonly db: AllocationDatabase['db'];
  readonly clock: Clock;
  readonly logger: Logger;
  readonly identitySecret: string;
  readonly outbox: Outbox;
  readonly health?: HealthRegistry;
  readonly onCommitted?: () => void;
}

const PAGE = 500;

const runBody = z
  .object({
    examId: z.string().min(1).max(64),
    /** Recompute a finalised run's snapshot and compare hashes (the base run unless `runId` names another). */
    verifyOnly: z.boolean().default(false),
    runId: z.uuid().optional(),
    /** A resolution run: seat the exceptions of the finalised runs in the nearest free seats (FR-ALLOC-009). */
    resolveExceptions: z.boolean().default(false),
  })
  .refine((b) => !(b.verifyOnly && b.resolveExceptions), {
    message: 'verifyOnly and resolveExceptions cannot be combined',
  })
  .refine((b) => b.verifyOnly || b.runId === undefined, {
    message: 'runId names the run to verify; it needs verifyOnly',
  });

export type RunRequest = Omit<z.input<typeof runBody>, 'examId'> & {
  examId: string;
  requestedBy: string;
};

export function runView(run: RunRow, snapshotHash?: Buffer | null) {
  return {
    runId: run.id,
    examId: run.examId,
    runNo: run.runNo,
    type: run.type,
    status: run.status,
    parentRunId: run.parentRunId,
    verifyOf: run.verifyOf,
    snapshotHash: snapshotHash?.toString('hex') ?? null,
    algorithmVersion: run.algorithmVersion,
    resultHash: run.resultHash?.toString('hex') ?? null,
    total: run.total,
    written: run.written,
    allocated: run.allocatedCount,
    exceptions: run.exceptionCount,
    summary: run.summary,
    published: run.publishedAt !== null,
    error: run.error,
    createdAt: run.createdAt.toISOString(),
    computedAt: run.computedAt?.toISOString() ?? null,
    finalisedAt: run.finalisedAt?.toISOString() ?? null,
  };
}

/**
 * Queues a run for an exam (FR-ALLOC-005, 007, 009): a base run; with `resolveExceptions` a resolution run (a delta
 * run whose parent is the finalised base run); or with `verifyOnly` a recomputation of a finalised run's snapshot. The
 * snapshot is frozen by the worker when it starts the run. Answers 409 when the exam already has a base run that has
 * not failed (a second base run after finalisation needs explicit approval, not offered yet), when a resolution run
 * is asked for before the base run is finalised, or while another resolution run is not yet finalised or discarded.
 */
export async function requestRun(
  tx: Tx,
  deps: Pick<AllocationDeps, 'outbox' | 'clock'>,
  input: RunRequest,
): Promise<RunRow> {
  // One request per exam at a time, so run numbers and the one-base-run rule never race.
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${`allocation-runs:${input.examId}`}))`,
  );
  const runs = await tx
    .select()
    .from(allocationRun)
    .where(and(eq(allocationRun.examId, input.examId), isNull(allocationRun.verifyOf)));
  const base = runs.find((r) => r.type === 'BASE' && r.status !== 'FAILED');
  const common = {
    id: randomUUID(),
    examId: input.examId,
    runNo: await nextRunNo(tx, input.examId),
    status: 'QUEUED' as const,
    requestedBy: input.requestedBy,
    createdAt: deps.clock.now(),
  };
  let values: typeof allocationRun.$inferInsert;
  if (input.verifyOnly) {
    const target = input.runId ? runs.find((r) => r.id === input.runId) : base;
    if (target?.status !== 'FINALISED' || !target.snapshotId) {
      throw new HttpError(409, 'NO_FINALISED_RUN', 'There is no finalised run to verify');
    }
    values = {
      ...common,
      type: target.type,
      parentRunId: target.parentRunId,
      snapshotId: target.snapshotId,
      verifyOf: target.id,
      algorithmVersion: target.algorithmVersion,
      cause: { verify: target.id },
    };
  } else if (input.resolveExceptions) {
    if (base?.status !== 'FINALISED') {
      throw new HttpError(
        409,
        'NO_FINALISED_RUN',
        'Exceptions are resolved after the base run is finalised',
      );
    }
    const open = runs.find((r) => r.type === 'DELTA' && ROLLBACKABLE.has(r.status));
    if (open) {
      throw new HttpError(
        409,
        'RUN_IN_PROGRESS',
        `Resolution run ${open.runNo} is ${open.status}; approve or discard it first`,
      );
    }
    values = {
      ...common,
      type: 'DELTA',
      parentRunId: base.id,
      algorithmVersion: RESOLVE_VERSION,
      cause: { resolveExceptions: true },
    };
  } else {
    if (base) {
      throw new HttpError(
        409,
        'BASE_RUN_EXISTS',
        base.status === 'FINALISED'
          ? 'This exam has a finalised base run; a new base run needs explicit approval'
          : `This exam already has a base run (${base.status})`,
      );
    }
    values = {
      ...common,
      type: 'BASE',
      algorithmVersion: ALGORITHM_VERSION,
      cause: { base: true },
    };
  }
  const [run] = await tx.insert(allocationRun).values(values).returning();
  await deps.outbox.addJob(tx, QUEUES.runs, runJob(run!.id));
  return run!;
}

/**
 * Discards a run that is queued, running or computed (never a finalised one): it ends FAILED and its seat claims,
 * exceptions and resolutions are rolled back, so the exam can be run again. A worker still writing the run stops at
 * its next chunk. Discarding twice changes nothing.
 */
export async function discardRun(tx: Tx, runId: string, by: string): Promise<RunRow> {
  const [run] = await tx
    .select()
    .from(allocationRun)
    .where(eq(allocationRun.id, runId))
    .for('update');
  if (!run) throw notFound();
  if (run.status === 'FAILED') return run;
  if (!ROLLBACKABLE.has(run.status)) {
    throw new HttpError(409, 'RUN_NOT_DISCARDABLE', `A ${run.status} run cannot be discarded`);
  }
  await rollBackRun(tx, run, `DISCARDED: by ${by}`);
  const [discarded] = await tx.select().from(allocationRun).where(eq(allocationRun.id, runId));
  return discarded!;
}

/** Finalises a computed run and queues its AllocationChanged events. Approving twice changes nothing. */
export async function approveRun(
  tx: Tx,
  deps: Pick<AllocationDeps, 'outbox' | 'clock'>,
  runId: string,
  approvedBy: string,
): Promise<RunRow> {
  const [run] = await tx
    .select()
    .from(allocationRun)
    .where(eq(allocationRun.id, runId))
    .for('update');
  if (!run) throw notFound();
  if (run.status === 'FINALISED') return run;
  if (run.status !== 'COMPUTED' || run.verifyOf) {
    throw new HttpError(409, 'RUN_NOT_APPROVABLE', `A ${run.status} run cannot be approved`);
  }
  const [finalised] = await tx
    .update(allocationRun)
    .set({ status: 'FINALISED', approvedBy, finalisedAt: deps.clock.now() })
    .where(eq(allocationRun.id, runId))
    .returning();
  await deps.outbox.addJob(tx, QUEUES.runs, publishJob(runId));
  return finalised!;
}

/** The controller's allocation API (openapi.yaml, Admin). */
export function buildAllocation(deps: AllocationDeps): Express {
  const { db, clock } = deps;
  const controller = requireIdentity(deps.identitySecret, ['CONTROLLER']);
  const reader = requireIdentity(deps.identitySecret, ['CONTROLLER', 'BOARD_ADMIN']);
  const userId = (req: Request) => (req.identity as Identity).userId;

  const withHashes = async (runs: RunRow[]) => {
    const ids = runs.map((r) => r.snapshotId).filter((s): s is string => s !== null);
    const hashes = ids.length
      ? await db
          .select({ id: allocationSnapshot.id, hash: allocationSnapshot.snapshotHash })
          .from(allocationSnapshot)
          .where(inArray(allocationSnapshot.id, ids))
      : [];
    return runs.map((r) => runView(r, hashes.find((h) => h.id === r.snapshotId)?.hash));
  };

  return createHttpApp(
    { logger: deps.logger, ...(deps.health ? { health: deps.health } : {}) },
    (app) => {
      app.post('/admin/allocation/runs', controller, ...jsonBody, async (req, res) => {
        const input = runBody.parse(req.body);
        const key = requireIdempotencyKey(req.get('idempotency-key'));
        const result = await db.transaction((tx) =>
          idempotent(
            tx,
            { scope: `allocation:${userId(req)}`, key, request: input, clock },
            async () => {
              const run = await requestRun(tx, deps, { ...input, requestedBy: userId(req) });
              return { statusCode: 202, body: runView(run) };
            },
          ),
        );
        deps.onCommitted?.();
        res.status(result.statusCode).json(result.body);
      });

      app.get('/admin/allocation/runs', reader, async (req, res) => {
        const examId = z.string().min(1).parse(req.query.examId);
        const runs = await db
          .select()
          .from(allocationRun)
          .where(eq(allocationRun.examId, examId))
          .orderBy(desc(allocationRun.runNo));
        res.json(await withHashes(runs));
      });

      app.get('/admin/allocation/runs/:runId', reader, async (req, res) => {
        const runId = z.uuid().safeParse(req.params.runId);
        if (!runId.success) throw notFound();
        const [run] = await db.select().from(allocationRun).where(eq(allocationRun.id, runId.data));
        if (!run) throw notFound();
        res.json((await withHashes([run]))[0]);
      });

      app.post('/admin/allocation/runs/:runId/approve', controller, async (req, res) => {
        const runId = z.uuid().safeParse(req.params.runId);
        if (!runId.success) throw notFound();
        const key = requireIdempotencyKey(req.get('idempotency-key'));
        const result = await db.transaction((tx) =>
          idempotent(
            tx,
            { scope: `allocation:${userId(req)}`, key, request: { approve: runId.data }, clock },
            async () => {
              const run = await approveRun(tx, deps, runId.data, userId(req));
              return { statusCode: 200, body: runView(run) };
            },
          ),
        );
        deps.onCommitted?.();
        res.status(result.statusCode).json(result.body);
      });

      app.post('/admin/allocation/runs/:runId/discard', controller, async (req, res) => {
        const runId = z.uuid().safeParse(req.params.runId);
        if (!runId.success) throw notFound();
        const key = requireIdempotencyKey(req.get('idempotency-key'));
        const result = await db.transaction((tx) =>
          idempotent(
            tx,
            { scope: `allocation:${userId(req)}`, key, request: { discard: runId.data }, clock },
            async () => {
              const run = await discardRun(tx, runId.data, userId(req));
              return { statusCode: 200, body: runView(run) };
            },
          ),
        );
        res.status(result.statusCode).json(result.body);
      });

      // Unplaced candidates of the exam's base run, with reason codes (FR-ALLOC-009).
      app.get('/admin/allocation/exceptions', reader, async (req, res) => {
        const query = z
          .object({ examId: z.string().min(1), cursor: z.uuid().optional() })
          .parse(req.query);
        const [base] = await db
          .select()
          .from(allocationRun)
          .where(
            and(
              eq(allocationRun.examId, query.examId),
              eq(allocationRun.type, 'BASE'),
              isNull(allocationRun.verifyOf),
              ne(allocationRun.status, 'FAILED'),
            ),
          );
        if (!base) {
          res.json({ runId: null, items: [], nextCursor: null });
          return;
        }
        const rows = await db
          .select({
            candidateId: allocationException.candidateId,
            reason: allocationException.reason,
            applicationId: allocCandidate.applicationId,
            districtPrefs: allocCandidate.districtPrefs,
            needsGroundFloor: allocCandidate.needsGroundFloor,
            needsScribe: allocCandidate.needsScribe,
          })
          .from(allocationException)
          .leftJoin(allocCandidate, eq(allocCandidate.candidateId, allocationException.candidateId))
          .where(
            and(
              eq(allocationException.runId, base.id),
              isNull(allocationException.resolvedRunId),
              ...(query.cursor ? [gt(allocationException.candidateId, query.cursor)] : []),
            ),
          )
          .orderBy(asc(allocationException.candidateId))
          .limit(PAGE);
        res.json({
          runId: base.id,
          items: rows,
          nextCursor: rows.length === PAGE ? rows.at(-1)!.candidateId : null,
        });
      });

      // Seats per centre-shift: capacity and use (invariant 2 visible to the controller).
      app.get('/admin/allocation/seats', reader, async (req, res) => {
        const query = z
          .object({ examId: z.string().min(1), district: z.string().optional() })
          .parse(req.query);
        const rows = await db
          .select()
          .from(seatCounter)
          .where(
            and(
              eq(seatCounter.examId, query.examId),
              ...(query.district ? [eq(seatCounter.districtCode, query.district)] : []),
            ),
          )
          .orderBy(asc(seatCounter.centreShiftId));
        res.json(
          rows.map((r) => ({
            centreShiftId: r.centreShiftId,
            districtCode: r.districtCode,
            status: r.status,
            capacity: { general: r.capGeneral, groundFloor: r.capGroundFloor, scribe: r.capScribe },
            used: {
              general: r.usedGeneral,
              groundFloor: r.usedGroundFloor,
              scribe: r.usedScribe,
              releasedGroundFloorToGeneral: r.releasedGfToGeneral,
            },
          })),
        );
      });
    },
  );
}
