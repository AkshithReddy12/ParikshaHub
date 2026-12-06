import type { Clock, Database } from '@ph/platform';
import {
  NonRetryableError,
  type Handler,
  type NewEvent,
  type Outbox,
  type Tx,
} from '@ph/platform/events';
import { and, asc, eq, gt, isNull, max, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import type { Logger } from 'pino';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import {
  ALGORITHM_VERSION,
  RELOCATE_VERSION,
  RESOLVE_VERSION,
  compute,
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
    const input = run.snapshotId
      ? await loadSnapshot(deps, run.snapshotId)
      : await freeze(deps, run);
    // Discarded by the controller while the input was being frozen.
    if (!input) return;
    const { snapshot, fingerprint } = input;
    const frozen = performance.now();
    const result = compute(snapshot);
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
    try {
      if (!(await writeChunks(deps, run, result, written, fingerprint))) {
        deps.logger.info({ runId }, 'run was discarded while writing; stopped');
        return;
      }
    } catch (err) {
      // Retrying cannot help these: the run ends FAILED with its claims rolled back, so the exam is not blocked.
      const reason = failureReason(err);
      if (!reason) throw err;
      await failRun(deps, await loadRun(deps, runId), reason);
      return;
    }
    await complete(deps, runId);
    deps.logger.info(
      { runId, writeMs: Math.round(performance.now() - computed), ...result.summary },
      'allocation run computed',
    );
  });
}

// ------------------------------------------------------------------ Snapshot

const READ_PAGE = 50_000;

interface FrozenInput {
  readonly snapshot: Snapshot;
  readonly fingerprint: string;
}

/** Status and capacities of every centre-shift of the exam, hashed (see allocation_snapshot.config_fingerprint). */
const FINGERPRINT_SQL = `
  SELECT encode(sha256(convert_to(coalesce(string_agg(
           centre_shift_id || ':' || status || ':' || cap_general || ':' || cap_ground_floor || ':' || cap_scribe,
           ',' ORDER BY centre_shift_id), ''), 'UTF8')), 'hex') AS f
    FROM seat_counter WHERE exam_id = $1`;

async function configFingerprint(client: pg.PoolClient, examId: string): Promise<string> {
  const { rows } = await client.query<{ f: string }>(FINGERPRINT_SQL, [examId]);
  return rows[0]!.f;
}

/**
 * Unplaced candidates for a resolution run: an exception of a finalised run of the exam, not yet resolved, and no
 * active seat.
 */
const UNPLACED_SQL = `
  SELECT c.candidate_id, c.application_id, c.submitted_at, c.submitted_at::text AS at, c.district_prefs,
         c.needs_ground_floor, c.needs_scribe
    FROM allocation_exception e
    JOIN allocation_run r ON r.id = e.run_id AND r.exam_id = $1 AND r.status = 'FINALISED'
    JOIN alloc_candidate c ON c.candidate_id = e.candidate_id AND c.exam_id = $1
   WHERE e.resolved_run_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM allocation a WHERE a.candidate_id = c.candidate_id AND a.exam_id = $1 AND a.active)
   ORDER BY c.submitted_at, c.application_id`;

/**
 * Candidates for a relocation run (FR-ALLOC-008): an active seat, from a finalised run, in a cancelled centre-shift of
 * the exam. Nobody else is read, so nobody else can move. A seat from a run not yet approved is left to that run: it
 * cannot be approved while it seats someone in a cancelled shift.
 */
const RELOCATE_SQL = `
  SELECT c.candidate_id, c.application_id, c.submitted_at, c.submitted_at::text AS at, c.district_prefs,
         c.needs_ground_floor, c.needs_scribe, s.district_code AS from_district, s.shift_id AS from_shift
    FROM seat_counter s
    JOIN allocation a ON a.centre_shift_id = s.centre_shift_id AND a.active AND a.exam_id = $1
    JOIN allocation_run r ON r.id = a.run_id AND r.status = 'FINALISED'
    JOIN alloc_candidate c ON c.candidate_id = a.candidate_id AND c.exam_id = $1
   WHERE s.exam_id = $1 AND s.status = 'CANCELLED'
   ORDER BY c.submitted_at, c.application_id`;

/**
 * Freezes the run's input (FR-ALLOC-001). A base run: the eligible candidates, active capacities and the latest
 * proximity policy. A resolution run: the unplaced candidates and the seats still free. A relocation run: the
 * candidates seated in cancelled centre-shifts and the seats still free. Undefined if the run was discarded meanwhile.
 */
async function freeze(deps: WorkerDeps, run: RunRow): Promise<FrozenInput | undefined> {
  const { pool, db } = deps.database;
  const client = await pool.connect();
  const resolve = run.type === 'DELTA';
  const relocating = run.algorithmVersion === RELOCATE_VERSION;
  let snapshot: Snapshot;
  let fingerprint: string;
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
        from_district?: string;
        from_shift?: string;
      }>(
        resolve
          ? relocating
            ? RELOCATE_SQL
            : UNPLACED_SQL
          : `SELECT candidate_id, application_id, submitted_at, submitted_at::text AS at, district_prefs,
                    needs_ground_floor, needs_scribe
               FROM alloc_candidate
              WHERE exam_id = $1 AND fee_settled
                AND ($2::timestamptz IS NULL OR (submitted_at, application_id) > ($2::timestamptz, $3::uuid))
              ORDER BY submitted_at, application_id
              LIMIT ${READ_PAGE}`,
        resolve ? [run.examId] : [run.examId, cursor?.at ?? null, cursor?.applicationId ?? null],
      );
      for (const r of rows) {
        candidates.push({
          candidateId: r.candidate_id,
          applicationId: r.application_id,
          submittedAt: r.submitted_at.getTime(),
          prefs: internPrefs(prefsCache, r.district_prefs),
          groundFloor: r.needs_ground_floor || r.needs_scribe,
          scribe: r.needs_scribe,
          ...(r.from_district && r.from_shift
            ? { from: { districtCode: r.from_district, shiftId: r.from_shift } }
            : {}),
        });
      }
      if (resolve || rows.length < READ_PAGE) break;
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
      released: number;
    }>(
      resolve
        ? // Seats still free. Released ground-floor seats count as general until a resolution run takes one back.
          `SELECT centre_shift_id, district_code, centre_code, shift_id,
                  cap_general + released_gf_to_general - used_general AS cap_general,
                  cap_ground_floor - used_ground_floor - released_gf_to_general AS cap_ground_floor,
                  cap_scribe - used_scribe AS cap_scribe, released_gf_to_general AS released
             FROM seat_counter WHERE exam_id = $1 AND status = 'ACTIVE'`
        : `SELECT centre_shift_id, district_code, centre_code, shift_id, cap_general, cap_ground_floor, cap_scribe,
                  0 AS released
             FROM seat_counter WHERE exam_id = $1 AND status = 'ACTIVE'`,
      [run.examId],
    );
    fingerprint = await configFingerprint(client, run.examId);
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
      algorithmVersion: resolve
        ? relocating
          ? RELOCATE_VERSION
          : RESOLVE_VERSION
        : ALGORITHM_VERSION,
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
        ...(resolve ? { releasedGroundFloor: r.released } : {}),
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
  const moved = await db.transaction(async (tx) => {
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
        configFingerprint: fingerprint,
      })
      .onConflictDoUpdate({
        target: allocationSnapshot.id,
        set: {
          frozenAt: deps.clock.now(),
          proximityVersion: snapshot.proximityVersion,
          candidateCount: snapshot.candidates.length,
          centreShiftCount: snapshot.centreShifts.length,
          snapshotHash: hash,
          configFingerprint: fingerprint,
        },
      });
    return tx
      .update(allocationRun)
      .set({ snapshotId, status: 'RUNNING', total: snapshot.candidates.length })
      .where(
        and(
          eq(allocationRun.id, run.id),
          isNull(allocationRun.snapshotId),
          eq(allocationRun.status, 'QUEUED'),
        ),
      )
      .returning({ id: allocationRun.id });
  });
  return moved.length ? { snapshot, fingerprint } : undefined;
}

async function loadSnapshot(deps: WorkerDeps, snapshotId: string): Promise<FrozenInput> {
  const [row] = await deps.database.db
    .select()
    .from(allocationSnapshot)
    .where(eq(allocationSnapshot.id, snapshotId));
  if (!row) throw new NonRetryableError(`snapshot ${snapshotId} is not recorded`);
  const bytes = await deps.store.get(row.objectKey);
  if (!bytes) throw new Error(`snapshot object ${row.objectKey} is missing`);
  return {
    snapshot: decodeSnapshot(bytes, row.snapshotHash),
    fingerprint: row.configFingerprint,
  };
}

// ------------------------------------------------------------------ Writing

/** A run that retrying cannot finish; `code` goes into the run's error (operations.md §2). */
export class RunFailure extends Error {
  constructor(
    readonly code: 'CONFIG_CHANGED' | 'CENTRE_INACTIVE' | 'CAPACITY_CHECK_FAILED' | 'SEAT_CONFLICT',
    message: string,
  ) {
    super(message);
  }
}

/** The error text for a run that cannot finish, or undefined for errors worth retrying (connections, timeouts). */
function failureReason(err: unknown): string | undefined {
  if (err instanceof RunFailure) return `${err.code}: ${err.message}`;
  const pgError = err as { code?: string; constraint?: string; message?: string };
  if (pgError.code === '23514') {
    return `CAPACITY_CHECK_FAILED: seat claim refused by ${pgError.constraint ?? 'a seat check'}`;
  }
  if (pgError.code === '23505') {
    return `SEAT_CONFLICT: ${pgError.constraint ?? 'unique'} (${pgError.message ?? ''})`;
  }
  return undefined;
}

/**
 * Writes placements [from, total) in chunks. Each chunk is one transaction: the allocation rows, the exceptions, the
 * seat counter claims (checked by the database, invariant 2), and the run's `written` counter. The chunk where pass 2
 * starts first releases unused ground-floor seats to general capacity (D-03 step 3; base runs only). False if the run
 * was discarded meanwhile.
 */
async function writeChunks(
  deps: WorkerDeps,
  run: RunRow,
  result: AllocationResult,
  from: number,
  fingerprint: string,
): Promise<boolean> {
  const size = deps.chunkSize ?? 5_000;
  const total = result.placements.length;
  const base = run.type === 'BASE';
  let start = from;
  while (start < total) {
    const limit = start < result.pass1Count ? result.pass1Count : total;
    const end = Math.min(start + size, limit);
    if (!(await writeChunk(deps, run, result, start, end, fingerprint))) return false;
    start = end;
    await deps.onChunkCommitted?.(end, total);
  }
  // A base run where every candidate needed an accessible seat never reaches pass 2; release for the record.
  if (base && result.pass1Count === total) {
    await deps.database.pool.query(
      `UPDATE seat_counter SET released_gf_to_general = cap_ground_floor - used_ground_floor
        WHERE exam_id = $1 AND status = 'ACTIVE'`,
      [run.examId],
    );
  }
  return true;
}

async function writeChunk(
  deps: WorkerDeps,
  run: RunRow,
  result: AllocationResult,
  start: number,
  end: number,
  fingerprint: string,
): Promise<boolean> {
  const base = run.type === 'BASE';
  const relocating = run.algorithmVersion === RELOCATE_VERSION;
  const chunk = result.placements.slice(start, end);
  const seats = chunk.filter((p) => p.centreShiftId !== null);
  const misses = chunk.filter((p) => p.reason !== null);
  const claims = new Map<
    string,
    { general: number; groundFloor: number; scribe: number; reclaimed: number }
  >();
  for (const p of seats) {
    const c = claims.get(p.centreShiftId!) ?? {
      general: 0,
      groundFloor: 0,
      scribe: 0,
      reclaimed: 0,
    };
    if (p.seatKind === 'GENERAL') c.general++;
    else c.groundFloor++;
    if (p.seatKind === 'SCRIBE') c.scribe++;
    if (p.fromReleased) c.reclaimed++;
    claims.set(p.centreShiftId!, c);
  }

  const client = await deps.database.pool.connect();
  try {
    await client.query('BEGIN');
    // The run row first, as the controller's discard does, so the two never deadlock on seat counters.
    const { rows: state } = await client.query<{ status: string; written: number }>(
      'SELECT status, written FROM allocation_run WHERE id = $1 FOR UPDATE',
      [run.id],
    );
    if (state[0]?.status !== 'RUNNING') {
      await client.query('ROLLBACK');
      return false;
    }
    if (state[0].written !== start) throw new Error('another worker wrote this chunk; stopping');
    // The capacities the result was computed from must still hold (a cut or a cancellation fails the run).
    if ((await configFingerprint(client, run.examId)) !== fingerprint) {
      throw new RunFailure(
        'CONFIG_CHANGED',
        'a centre-shift capacity or status changed after the snapshot was frozen',
      );
    }
    if (base && start === result.pass1Count) {
      await client.query(
        `UPDATE seat_counter SET released_gf_to_general = cap_ground_floor - used_ground_floor
          WHERE exam_id = $1 AND status = 'ACTIVE'`,
        [run.examId],
      );
    }
    // A relocation run first takes every chunk candidate's cancelled seat away (undone if the run is discarded), then
    // writes their next version: the new seat, or the withdrawal of the old one for a candidate with no free seat.
    const from = relocating ? await vacate(client, run, chunk) : undefined;
    if (from && misses.length) {
      await client.query(
        `INSERT INTO allocation
           (id, run_id, candidate_id, exam_id, centre_shift_id, seat_kind, allocation_version, active)
         SELECT u.id, $1, u.candidate_id, $2, u.centre_shift_id, u.seat_kind::seat_kind, u.version + 1, false
           FROM unnest($3::uuid[], $4::uuid[], $5::text[], $6::text[], $7::int[])
             AS u(id, candidate_id, centre_shift_id, seat_kind, version)`,
        [
          run.id,
          run.examId,
          misses.map(() => uuidv7()),
          misses.map((p) => p.candidateId),
          misses.map((p) => from.get(p.candidateId)!.centreShiftId),
          misses.map((p) => from.get(p.candidateId)!.seatKind),
          misses.map((p) => from.get(p.candidateId)!.version),
        ],
      );
    }
    if (seats.length) {
      // A base run is every candidate's first seat; a resolution run gives the next version.
      const version = base
        ? '1'
        : `coalesce((SELECT max(p.allocation_version) FROM allocation p
                      WHERE p.candidate_id = u.candidate_id AND p.exam_id = $2), 0) + 1`;
      await client.query(
        `INSERT INTO allocation
           (id, run_id, candidate_id, exam_id, centre_shift_id, seat_kind, allocation_version, active, from_released)
         SELECT u.id, $1, u.candidate_id, $2, u.centre_shift_id, u.seat_kind::seat_kind, ${version}, true, u.reclaimed
           FROM unnest($3::uuid[], $4::uuid[], $5::text[], $6::text[], $7::boolean[])
             AS u(id, candidate_id, centre_shift_id, seat_kind, reclaimed)`,
        [
          run.id,
          run.examId,
          seats.map(() => uuidv7()),
          seats.map((p) => p.candidateId),
          seats.map((p) => p.centreShiftId),
          seats.map((p) => p.seatKind),
          seats.map((p) => p.fromReleased === true),
        ],
      );
      const ids = [...claims.keys()];
      const updated = await client.query(
        `UPDATE seat_counter s
            SET used_general = s.used_general + v.general,
                used_ground_floor = s.used_ground_floor + v.ground_floor,
                used_scribe = s.used_scribe + v.scribe,
                released_gf_to_general = s.released_gf_to_general - v.reclaimed
           FROM unnest($1::text[], $2::int[], $3::int[], $4::int[], $5::int[])
             AS v(id, general, ground_floor, scribe, reclaimed)
          WHERE s.centre_shift_id = v.id AND s.status = 'ACTIVE'`,
        [
          ids,
          ids.map((id) => claims.get(id)!.general),
          ids.map((id) => claims.get(id)!.groundFloor),
          ids.map((id) => claims.get(id)!.scribe),
          ids.map((id) => claims.get(id)!.reclaimed),
        ],
      );
      if (updated.rowCount !== ids.length) {
        throw new RunFailure(
          'CENTRE_INACTIVE',
          'a centre-shift in the snapshot is no longer active; the run cannot claim it',
        );
      }
      if (!base && !relocating) {
        // The seated candidates' exceptions are resolved by this run (undone if it is discarded).
        await client.query(
          `UPDATE allocation_exception e SET resolved_run_id = $1
             FROM allocation_run r
            WHERE r.id = e.run_id AND r.exam_id = $2 AND e.resolved_run_id IS NULL
              AND e.candidate_id = ANY($3::uuid[])`,
          [run.id, run.examId, seats.map((p) => p.candidateId)],
        );
      }
    }
    // A resolution run leaves the candidates it cannot place on their existing exception.
    if ((base || relocating) && misses.length) {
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
    await client.query('UPDATE allocation_run SET written = $2 WHERE id = $1', [run.id, end]);
    await client.query('COMMIT');
    return true;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

interface Vacated {
  readonly centreShiftId: string;
  readonly seatKind: string;
  readonly version: number;
}

/**
 * Takes the chunk's candidates off their seats in cancelled centre-shifts (marked as taken by this run) and releases
 * those seats in the cancelled shifts' counters. Every candidate must still hold such a seat: the snapshot was frozen
 * from them and only this run moves them, so anything else stops the run.
 */
async function vacate(
  client: pg.PoolClient,
  run: RunRow,
  chunk: readonly Placement[],
): Promise<Map<string, Vacated>> {
  const { rows } = await client.query<{
    candidate_id: string;
    centre_shift_id: string;
    seat_kind: string;
    allocation_version: number;
  }>(
    `UPDATE allocation a SET active = false, superseded_by_run = $1
       FROM seat_counter s
      WHERE s.centre_shift_id = a.centre_shift_id AND s.status = 'CANCELLED'
        AND a.exam_id = $2 AND a.active AND a.candidate_id = ANY($3::uuid[])
     RETURNING a.candidate_id, a.centre_shift_id, a.seat_kind, a.allocation_version`,
    [run.id, run.examId, chunk.map((p) => p.candidateId)],
  );
  if (rows.length !== chunk.length) {
    throw new RunFailure(
      'SEAT_CONFLICT',
      `${chunk.length - rows.length} candidates of the snapshot no longer hold a seat in a cancelled centre-shift`,
    );
  }
  await client.query(
    `UPDATE seat_counter s
        SET used_general = s.used_general - v.general,
            used_ground_floor = s.used_ground_floor - v.ground_floor,
            used_scribe = s.used_scribe - v.scribe
       FROM (SELECT centre_shift_id,
                    count(*) FILTER (WHERE seat_kind = 'GENERAL')::int AS general,
                    count(*) FILTER (WHERE seat_kind <> 'GENERAL')::int AS ground_floor,
                    count(*) FILTER (WHERE seat_kind = 'SCRIBE')::int AS scribe
               FROM unnest($1::text[], $2::text[]) AS u(centre_shift_id, seat_kind)
              GROUP BY centre_shift_id) v
      WHERE s.centre_shift_id = v.centre_shift_id`,
    [rows.map((r) => r.centre_shift_id), rows.map((r) => r.seat_kind)],
  );
  return new Map(
    rows.map((r) => [
      r.candidate_id,
      { centreShiftId: r.centre_shift_id, seatKind: r.seat_kind, version: r.allocation_version },
    ]),
  );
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
        parentRunId: run.parentRunId,
        snapshotHash: snapshot?.hash.toString('hex'),
        algorithmVersion: run.algorithmVersion,
        resultHash: run.resultHash?.toString('hex'),
        allocatedCount: run.allocatedCount,
        exceptionCount: run.exceptionCount,
      },
    });
    // A relocation run with nobody to move (its cancellation was already covered by another run) needs no review:
    // it is finalised at once, so it never holds up a resolution run.
    if (run.algorithmVersion === RELOCATE_VERSION && run.total === 0) {
      const now = deps.clock.now();
      await tx
        .update(allocationRun)
        .set({
          status: 'FINALISED',
          approvedBy: 'system:nothing-to-move',
          finalisedAt: now,
          publishedAt: now,
        })
        .where(eq(allocationRun.id, run.id));
    }
  });
}

/** A run that cannot finish: its rows and seat claims are removed, so the exam can be run again. */
async function failRun(deps: WorkerDeps, run: RunRow, error: string): Promise<void> {
  deps.logger.error({ runId: run.id, error }, 'allocation run failed');
  await deps.database.db.transaction(async (tx) => {
    const [locked] = await tx
      .select()
      .from(allocationRun)
      .where(eq(allocationRun.id, run.id))
      .for('update');
    if (locked && ROLLBACKABLE.has(locked.status)) await rollBackRun(tx, locked, error);
  });
}

/** Runs that can still be failed or discarded; a finalised run's seats are the candidates' and stay. */
export const ROLLBACKABLE = new Set(['QUEUED', 'RUNNING', 'COMPUTED']);

/**
 * Ends a run FAILED and takes back everything it wrote: its seats, exceptions and resolutions. The seat counters are
 * recomputed from the active seats that remain (other runs' claims, finalised ones included, are kept), and ground-
 * floor seats a resolution run took back are released again. The caller holds the run row lock.
 */
export async function rollBackRun(tx: Tx, run: RunRow, error: string): Promise<void> {
  if (!run.verifyOf) {
    // The seats that remain: other runs' active seats, and the seats a relocation run took away (given back below).
    await tx.execute(sql`
      UPDATE seat_counter s
         SET used_general = coalesce(a.general, 0),
             used_ground_floor = coalesce(a.ground_floor, 0),
             used_scribe = coalesce(a.scribe, 0),
             released_gf_to_general = CASE WHEN ${run.type} = 'BASE' THEN 0
                                           ELSE s.released_gf_to_general + coalesce(r.reclaimed, 0) END
        FROM seat_counter k
        LEFT JOIN (SELECT centre_shift_id,
                          count(*) FILTER (WHERE seat_kind = 'GENERAL') AS general,
                          count(*) FILTER (WHERE seat_kind <> 'GENERAL') AS ground_floor,
                          count(*) FILTER (WHERE seat_kind = 'SCRIBE') AS scribe
                     FROM allocation
                    WHERE exam_id = ${run.examId}
                      AND ((active AND run_id <> ${run.id}) OR superseded_by_run = ${run.id})
                    GROUP BY centre_shift_id) a ON a.centre_shift_id = k.centre_shift_id
        LEFT JOIN (SELECT centre_shift_id, count(*) AS reclaimed
                     FROM allocation WHERE run_id = ${run.id} AND from_released
                    GROUP BY centre_shift_id) r ON r.centre_shift_id = k.centre_shift_id
       WHERE s.centre_shift_id = k.centre_shift_id AND k.exam_id = ${run.examId}`);
    await tx.execute(sql`DELETE FROM allocation WHERE run_id = ${run.id}`);
    await tx.execute(
      sql`UPDATE allocation SET active = true, superseded_by_run = NULL WHERE superseded_by_run = ${run.id}`,
    );
    await tx.execute(
      sql`UPDATE allocation_exception SET resolved_run_id = NULL WHERE resolved_run_id = ${run.id}`,
    );
    await tx.execute(sql`DELETE FROM allocation_exception WHERE run_id = ${run.id}`);
  }
  await tx
    .update(allocationRun)
    .set({ status: 'FAILED', error, written: 0 })
    .where(eq(allocationRun.id, run.id));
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
        rows.map((a) => {
          // The run's seat (a later relocation may have taken it away since: the next version says so), or a
          // relocation run's withdrawal of a cancelled seat for a candidate it could not place.
          const seated = a.active || a.supersededByRun !== null;
          return {
            type: 'AllocationChanged',
            schemaVersion: '1.0',
            aggregate: { type: 'Allocation', id: a.candidateId, version: a.allocationVersion },
            payload: {
              candidateId: a.candidateId,
              examId: a.examId,
              allocationVersion: a.allocationVersion,
              runId: a.runId,
              centreShiftId: seated ? a.centreShiftId : null,
              seatKind: seated ? a.seatKind : null,
              active: seated,
              reason: changeReason(run),
            },
          };
        }),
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

/** AllocationChanged `reason`: which kind of run made the change. */
function changeReason(run: RunRow): string {
  if (run.type === 'BASE') return 'BASE_RUN';
  return run.algorithmVersion === RELOCATE_VERSION ? 'CENTRE_CANCELLED' : 'EXCEPTION_RESOLVED';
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
