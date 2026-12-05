import type { Clock, Database } from '@ph/platform';
import { NonRetryableError, type Handler, type NewEvent, type Outbox } from '@ph/platform/events';
import { and, asc, eq, gt, isNull, max } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import type { Logger } from 'pino';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import {
  ALGORITHM_VERSION,
  allocate,
  internPrefs,
  decodeSnapshot,
  encodeSnapshot,
  type AllocationResult,
  type Placement,
  type Snapshot,
  type SnapshotCandidate,
} from './allocate.js';
import { allocation, allocationRun, allocationSnapshot, type tables } from './schema.js';
import type { SnapshotStore } from './storage.js';

/** Work queue for runs (events.md §3): RunAllocation, then PublishAllocations after approval. */
export const QUEUES = { runs: 'allocation.runs' } as const;

export type AllocationDatabase = Database<typeof tables>;
export type RunRow = typeof allocationRun.$inferSelect;

export interface WorkerDeps {
  readonly database: AllocationDatabase;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly outbox: Outbox;
  readonly store: SnapshotStore;
  /** Placements written per transaction. Default 5,000. */
  readonly chunkSize?: number;
  /** AllocationChanged events per transaction after approval. Default 5,000. */
  readonly publishBatch?: number;
  /** Called after each chunk commits (progress metrics; tests stop the worker here to prove it resumes). */
  readonly onChunkCommitted?: (written: number, total: number) => void | Promise<void>;
}

const jobBody = z.object({ runId: z.uuid() });

/** The allocation-worker's handler for `allocation.runs`. */
export function allocationJobs(deps: WorkerDeps): Handler {
  return async (envelope) => {
    const parsed = jobBody.safeParse(envelope.payload);
    if (!parsed.success)
      throw new NonRetryableError(`bad ${envelope.type}: ${parsed.error.message}`);
    if (envelope.type === 'RunAllocation') return runAllocation(deps, parsed.data.runId);
    if (envelope.type === 'PublishAllocations') return publishAllocations(deps, parsed.data.runId);
    throw new NonRetryableError(`allocation-worker does not handle ${envelope.type}`);
  };
}

export const runJob = (runId: string, version = 1): NewEvent<{ runId: string }> => ({
  type: 'RunAllocation',
  schemaVersion: '1.0',
  aggregate: { type: 'AllocationRun', id: runId, version },
  payload: { runId },
});

export const publishJob = (runId: string): NewEvent<{ runId: string }> => ({
  type: 'PublishAllocations',
  schemaVersion: '1.0',
  aggregate: { type: 'AllocationRun', id: runId, version: 2 },
  payload: { runId },
});

const TERMINAL = new Set(['COMPUTED', 'FINALISED', 'FAILED']);

async function loadRun(deps: WorkerDeps, runId: string): Promise<RunRow> {
  const [run] = await deps.database.db
    .select()
    .from(allocationRun)
    .where(eq(allocationRun.id, runId));
  if (!run) throw new NonRetryableError(`unknown run ${runId}`);
  return run;
}

/**
 * One run per exam at a time (events.md §3): a session advisory lock held for the whole job, released when the job
 * ends or its connection dies. A second worker gets an error and the job is retried later.
 */
async function withExamLock<T>(pool: pg.Pool, examId: string, fn: () => Promise<T>): Promise<T> {
  const client = await pool.connect();
  const key = `allocation:${examId}`;
  try {
    const { rows } = await client.query<{ ok: boolean }>(
      'SELECT pg_try_advisory_lock(hashtext($1)) AS ok',
      [key],
    );
    if (!rows[0]?.ok) throw new Error(`another worker is running an allocation for ${examId}`);
    try {
      return await fn();
    } finally {
      await client.query('SELECT pg_advisory_unlock(hashtext($1))', [key]).catch(() => undefined);
    }
  } finally {
    client.release();
  }
}

/**
 * RunAllocation: freeze the input (once), compute the assignment in memory, then write it in chunks under the seat
 * checks. Each chunk commits with the run's `written` counter, so a worker that dies resumes after the last chunk:
 * the recomputation over the same snapshot is identical (checked by the result hash) and nothing is written twice.
 * Finalised, computed and failed runs are left alone (FR-ALLOC-007).
 */
export async function runAllocation(deps: WorkerDeps, runId: string): Promise<void> {
  const first = await loadRun(deps, runId);
  if (TERMINAL.has(first.status)) {
    deps.logger.info({ runId, status: first.status }, 'run already settled; nothing to do');
    return;
  }
  await withExamLock(deps.database.pool, first.examId, async () => {
    const run = await loadRun(deps, runId);
    if (TERMINAL.has(run.status)) return;
    const started = performance.now();
    const snapshot = run.snapshotId
      ? await loadSnapshot(deps, run.snapshotId)
      : await freeze(deps, run);
    const frozen = performance.now();
    const result = allocate(snapshot);
    const computed = performance.now();
    deps.logger.info(
      {
        runId,
        candidates: snapshot.candidates.length,
        snapshotMs: Math.round(frozen - started),
        computeMs: Math.round(computed - frozen),
        heapMiB: Math.round(process.memoryUsage().heapUsed / 1048576),
        rssMiB: Math.round(process.memoryUsage().rss / 1048576),
      },
      'allocation computed',
    );

    if (run.verifyOf) {
      await finishVerification(deps, run, result);
      return;
    }
    if (run.resultHash && !run.resultHash.equals(result.resultHash)) {
      // Cannot happen for a pure function over a hashed snapshot; if it does, stop rather than write a mix.
      await failRun(
        deps,
        run,
        'RESULT_HASH_MISMATCH: recomputation differs from the stored result',
      );
      return;
    }
    if (!run.resultHash) {
      await deps.database.db
        .update(allocationRun)
        .set({
          resultHash: result.resultHash,
          allocatedCount: result.summary.allocated,
          exceptionCount:
            result.summary.exceptions.NO_ACCESSIBLE_SEAT +
            result.summary.exceptions.NO_SEAT_IN_RANGE,
          summary: result.summary,
        })
        .where(and(eq(allocationRun.id, runId), isNull(allocationRun.resultHash)));
    }
    const { written } = await loadRun(deps, runId);
    await writeChunks(deps, run, result, written);
    await complete(deps, runId);
    deps.logger.info(
      { runId, writeMs: Math.round(performance.now() - computed), ...result.summary },
      'allocation run computed',
    );
  });
}

// ------------------------------------------------------------------ Snapshot

const READ_PAGE = 50_000;

/** Freezes the eligible candidates, active capacities and the latest proximity policy (FR-ALLOC-001). */
async function freeze(deps: WorkerDeps, run: RunRow): Promise<Snapshot> {
  const { pool, db } = deps.database;
  const client = await pool.connect();
  let snapshot: Snapshot;
  try {
    // One consistent view across every page.
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const candidates: SnapshotCandidate[] = [];
    const prefsCache = new Map<string, string[]>();
    let cursor: { at: string; applicationId: string } | undefined;
    for (;;) {
      const { rows } = await client.query<{
        candidate_id: string;
        application_id: string;
        submitted_at: Date;
        at: string;
        district_prefs: string[];
        needs_ground_floor: boolean;
        needs_scribe: boolean;
      }>(
        `SELECT candidate_id, application_id, submitted_at, submitted_at::text AS at, district_prefs,
                needs_ground_floor, needs_scribe
           FROM alloc_candidate
          WHERE exam_id = $1 AND fee_settled
            AND ($2::timestamptz IS NULL OR (submitted_at, application_id) > ($2::timestamptz, $3::uuid))
          ORDER BY submitted_at, application_id
          LIMIT ${READ_PAGE}`,
        [run.examId, cursor?.at ?? null, cursor?.applicationId ?? null],
      );
      for (const r of rows) {
        candidates.push({
          candidateId: r.candidate_id,
          applicationId: r.application_id,
          submittedAt: r.submitted_at.getTime(),
          prefs: internPrefs(prefsCache, r.district_prefs),
          groundFloor: r.needs_ground_floor || r.needs_scribe,
          scribe: r.needs_scribe,
        });
      }
      if (rows.length < READ_PAGE) break;
      const last = rows.at(-1)!;
      cursor = { at: last.at, applicationId: last.application_id };
    }
    const counters = await client.query<{
      centre_shift_id: string;
      district_code: string;
      centre_code: string;
      shift_id: string;
      cap_general: number;
      cap_ground_floor: number;
      cap_scribe: number;
    }>(
      `SELECT centre_shift_id, district_code, centre_code, shift_id, cap_general, cap_ground_floor, cap_scribe
         FROM seat_counter WHERE exam_id = $1 AND status = 'ACTIVE'`,
      [run.examId],
    );
    const version = await client.query<{ v: number | null }>(
      'SELECT max(version) AS v FROM alloc_proximity',
    );
    const proximityVersion = version.rows[0]?.v ?? 0;
    const policy = await client.query<{ district_code: string; nearby: string[] }>(
      'SELECT district_code, nearby FROM alloc_proximity WHERE version = $1',
      [proximityVersion],
    );
    await client.query('COMMIT');
    snapshot = {
      examId: run.examId,
      algorithmVersion: ALGORITHM_VERSION,
      proximityVersion,
      proximity: Object.fromEntries(policy.rows.map((r) => [r.district_code, r.nearby])),
      centreShifts: counters.rows.map((r) => ({
        id: r.centre_shift_id,
        districtCode: r.district_code,
        centreCode: r.centre_code,
        shiftId: r.shift_id,
        generalSeats: r.cap_general,
        groundFloorSeats: r.cap_ground_floor,
        scribeSlots: r.cap_scribe,
      })),
      candidates,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }

  const { gzipped, hash } = encodeSnapshot(snapshot);
  // The run id names its snapshot, so a retry after a crash overwrites the same object.
  const snapshotId = run.id;
  const objectKey = `snapshots/${snapshotId}.json.gz`;
  await deps.store.put(objectKey, gzipped);
  await db.transaction(async (tx) => {
    await tx
      .insert(allocationSnapshot)
      .values({
        id: snapshotId,
        examId: run.examId,
        frozenAt: deps.clock.now(),
        proximityVersion: snapshot.proximityVersion,
        candidateCount: snapshot.candidates.length,
        centreShiftCount: snapshot.centreShifts.length,
        snapshotHash: hash,
        objectKey,
      })
      .onConflictDoUpdate({
        target: allocationSnapshot.id,
        set: {
          frozenAt: deps.clock.now(),
          proximityVersion: snapshot.proximityVersion,
          candidateCount: snapshot.candidates.length,
          centreShiftCount: snapshot.centreShifts.length,
          snapshotHash: hash,
        },
      });
    await tx
      .update(allocationRun)
      .set({ snapshotId, status: 'RUNNING', total: snapshot.candidates.length })
      .where(and(eq(allocationRun.id, run.id), isNull(allocationRun.snapshotId)));
  });
  return snapshot;
}

async function loadSnapshot(deps: WorkerDeps, snapshotId: string): Promise<Snapshot> {
  const [row] = await deps.database.db
    .select()
    .from(allocationSnapshot)
    .where(eq(allocationSnapshot.id, snapshotId));
  if (!row) throw new NonRetryableError(`snapshot ${snapshotId} is not recorded`);
  const bytes = await deps.store.get(row.objectKey);
  if (!bytes) throw new Error(`snapshot object ${row.objectKey} is missing`);
  return decodeSnapshot(bytes, row.snapshotHash);
}

// ------------------------------------------------------------------ Writing

/**
 * Writes placements [from, total) in chunks. Each chunk is one transaction: the allocation rows, the exceptions, the
 * seat counter claims (checked by the database, invariant 2), and the run's `written` counter. The chunk where pass 2
 * starts first releases unused ground-floor seats to general capacity (D-03 step 3).
 */
async function writeChunks(
  deps: WorkerDeps,
  run: RunRow,
  result: AllocationResult,
  from: number,
): Promise<void> {
  const size = deps.chunkSize ?? 5_000;
  const total = result.placements.length;
  let start = from;
  while (start < total) {
    const limit = start < result.pass1Count ? result.pass1Count : total;
    const end = Math.min(start + size, limit);
    await writeChunk(deps, run, result, start, end);
    start = end;
    await deps.onChunkCommitted?.(end, total);
  }
  // A run where every candidate needed an accessible seat never reaches pass 2; release for the record.
  if (result.pass1Count === total) {
    await deps.database.pool.query(
      `UPDATE seat_counter SET released_gf_to_general = cap_ground_floor - used_ground_floor
        WHERE exam_id = $1 AND status = 'ACTIVE'`,
      [run.examId],
    );
  }
}

async function writeChunk(
  deps: WorkerDeps,
  run: RunRow,
  result: AllocationResult,
  start: number,
  end: number,
): Promise<void> {
  const chunk = result.placements.slice(start, end);
  const seats = chunk.filter((p) => p.centreShiftId !== null);
  const misses = chunk.filter((p) => p.reason !== null);
  const claims = new Map<string, { general: number; groundFloor: number; scribe: number }>();
  for (const p of seats) {
    const c = claims.get(p.centreShiftId!) ?? { general: 0, groundFloor: 0, scribe: 0 };
    if (p.seatKind === 'GENERAL') c.general++;
    else c.groundFloor++;
    if (p.seatKind === 'SCRIBE') c.scribe++;
    claims.set(p.centreShiftId!, c);
  }

  const client = await deps.database.pool.connect();
  try {
    await client.query('BEGIN');
    if (start === result.pass1Count) {
      await client.query(
        `UPDATE seat_counter SET released_gf_to_general = cap_ground_floor - used_ground_floor
          WHERE exam_id = $1 AND status = 'ACTIVE'`,
        [run.examId],
      );
    }
    if (seats.length) {
      await client.query(
        `INSERT INTO allocation (id, run_id, candidate_id, exam_id, centre_shift_id, seat_kind, allocation_version, active)
         SELECT u.id, $1, u.candidate_id, $2, u.centre_shift_id, u.seat_kind::seat_kind, 1, true
           FROM unnest($3::uuid[], $4::uuid[], $5::text[], $6::text[]) AS u(id, candidate_id, centre_shift_id, seat_kind)`,
        [
          run.id,
          run.examId,
          seats.map(() => uuidv7()),
          seats.map((p) => p.candidateId),
          seats.map((p) => p.centreShiftId),
          seats.map((p) => p.seatKind),
        ],
      );
      const ids = [...claims.keys()];
      const updated = await client.query(
        `UPDATE seat_counter s
            SET used_general = s.used_general + v.general,
                used_ground_floor = s.used_ground_floor + v.ground_floor,
                used_scribe = s.used_scribe + v.scribe
           FROM unnest($1::text[], $2::int[], $3::int[], $4::int[]) AS v(id, general, ground_floor, scribe)
          WHERE s.centre_shift_id = v.id AND s.status = 'ACTIVE'`,
        [
          ids,
          ids.map((id) => claims.get(id)!.general),
          ids.map((id) => claims.get(id)!.groundFloor),
          ids.map((id) => claims.get(id)!.scribe),
        ],
      );
      if (updated.rowCount !== ids.length) {
        throw new Error(
          'a centre-shift in the snapshot is no longer active; the run cannot claim it',
        );
      }
    }
    if (misses.length) {
      await client.query(
        `INSERT INTO allocation_exception (candidate_id, run_id, reason)
         SELECT u.candidate_id, $1, u.reason FROM unnest($2::uuid[], $3::text[]) AS u(candidate_id, reason)`,
        [run.id, misses.map((p) => p.candidateId), misses.map((p) => p.reason)],
      );
      await deps.outbox.addMany(
        drizzle({ client }),
        misses.map((p) => exceptionRaised(run, p)),
      );
    }
    const progressed = await client.query(
      'UPDATE allocation_run SET written = $3 WHERE id = $1 AND written = $2',
      [run.id, start, end],
    );
    if (progressed.rowCount !== 1) throw new Error('another worker wrote this chunk; stopping');
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

const exceptionRaised = (run: RunRow, p: Placement): NewEvent => ({
  type: 'AllocationExceptionRaised',
  schemaVersion: '1.0',
  aggregate: { type: 'AllocationException', id: `${run.id}:${p.candidateId}`, version: 1 },
  payload: { candidateId: p.candidateId, examId: run.examId, runId: run.id, reason: p.reason },
});

async function complete(deps: WorkerDeps, runId: string): Promise<void> {
  await deps.database.db.transaction(async (tx) => {
    const [run] = await tx
      .update(allocationRun)
      .set({ status: 'COMPUTED', computedAt: deps.clock.now() })
      .where(and(eq(allocationRun.id, runId), eq(allocationRun.status, 'RUNNING')))
      .returning();
    if (!run) return;
    const [snapshot] = await tx
      .select({ hash: allocationSnapshot.snapshotHash })
      .from(allocationSnapshot)
      .where(eq(allocationSnapshot.id, run.snapshotId!));
    await deps.outbox.add(tx, {
      type: 'AllocationRunCompleted',
      schemaVersion: '1.0',
      aggregate: { type: 'AllocationRun', id: run.id, version: 1 },
      payload: {
        runId: run.id,
        examId: run.examId,
        runNo: run.runNo,
        type: run.type,
        snapshotHash: snapshot?.hash.toString('hex'),
        algorithmVersion: run.algorithmVersion,
        resultHash: run.resultHash?.toString('hex'),
        allocatedCount: run.allocatedCount,
        exceptionCount: run.exceptionCount,
      },
    });
  });
}

/** A run that cannot finish: its rows and seat claims are removed, so the exam can be run again. */
async function failRun(deps: WorkerDeps, run: RunRow, error: string): Promise<void> {
  deps.logger.error({ runId: run.id, error }, 'allocation run failed');
  const client = await deps.database.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM allocation WHERE run_id = $1', [run.id]);
    await client.query('DELETE FROM allocation_exception WHERE run_id = $1', [run.id]);
    // The base run is the only writer of seat claims for its exam.
    await client.query(
      `UPDATE seat_counter SET used_general = 0, used_ground_floor = 0, used_scribe = 0, released_gf_to_general = 0
        WHERE exam_id = $1`,
      [run.examId],
    );
    await client.query(
      `UPDATE allocation_run SET status = 'FAILED', error = $2, written = 0 WHERE id = $1`,
      [run.id, error],
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** verifyOnly: the recomputation of a finalised snapshot must match its result hash; nothing else is written. */
async function finishVerification(
  deps: WorkerDeps,
  run: RunRow,
  result: AllocationResult,
): Promise<void> {
  const target = await loadRun(deps, run.verifyOf!);
  const matches = target.resultHash?.equals(result.resultHash) ?? false;
  await deps.database.db
    .update(allocationRun)
    .set({
      status: matches ? 'COMPUTED' : 'FAILED',
      resultHash: result.resultHash,
      total: result.placements.length,
      allocatedCount: result.summary.allocated,
      exceptionCount:
        result.summary.exceptions.NO_ACCESSIBLE_SEAT + result.summary.exceptions.NO_SEAT_IN_RANGE,
      summary: result.summary,
      computedAt: deps.clock.now(),
      error: matches
        ? null
        : 'RESULT_HASH_MISMATCH: the recomputation differs from the finalised run',
    })
    .where(eq(allocationRun.id, run.id));
  deps.logger.info({ runId: run.id, verifyOf: target.id, matches }, 'verification run finished');
}

// ------------------------------------------------------------------ Publishing after approval

/**
 * PublishAllocations: one AllocationChanged per seat of a finalised run (FR-ALLOC-010), in batches that commit with
 * the run's publish cursor, so a crash resumes where it stopped and no event is added twice.
 */
export async function publishAllocations(deps: WorkerDeps, runId: string): Promise<void> {
  const batch = deps.publishBatch ?? 5_000;
  for (;;) {
    const done = await deps.database.db.transaction(async (tx) => {
      const [run] = await tx
        .select()
        .from(allocationRun)
        .where(eq(allocationRun.id, runId))
        .for('update');
      if (!run) throw new NonRetryableError(`unknown run ${runId}`);
      if (run.status !== 'FINALISED' || run.publishedAt) return true;
      const rows = await tx
        .select()
        .from(allocation)
        .where(
          and(
            eq(allocation.runId, runId),
            ...(run.publishCursor ? [gt(allocation.id, run.publishCursor)] : []),
          ),
        )
        .orderBy(asc(allocation.id))
        .limit(batch);
      if (rows.length === 0) {
        await tx
          .update(allocationRun)
          .set({ publishedAt: deps.clock.now() })
          .where(eq(allocationRun.id, runId));
        return true;
      }
      await deps.outbox.addMany(
        tx,
        rows.map((a) => ({
          type: 'AllocationChanged',
          schemaVersion: '1.0',
          aggregate: { type: 'Allocation', id: a.candidateId, version: a.allocationVersion },
          payload: {
            candidateId: a.candidateId,
            examId: a.examId,
            allocationVersion: a.allocationVersion,
            runId: a.runId,
            centreShiftId: a.centreShiftId,
            seatKind: a.seatKind,
            active: a.active,
            reason: 'BASE_RUN',
          },
        })),
      );
      await tx
        .update(allocationRun)
        .set({ publishCursor: rows.at(-1)!.id })
        .where(eq(allocationRun.id, runId));
      return false;
    });
    if (done) return;
  }
}

/** The next run number for an exam. */
export async function nextRunNo(
  tx: Pick<AllocationDatabase['db'], 'select'>,
  examId: string,
): Promise<number> {
  const [row] = await tx
    .select({ n: max(allocationRun.runNo) })
    .from(allocationRun)
    .where(eq(allocationRun.examId, examId));
  return (row?.n ?? 0) + 1;
}
