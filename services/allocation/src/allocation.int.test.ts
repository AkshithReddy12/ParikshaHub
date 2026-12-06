import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { demoCatalog } from '@ph/catalog';
import {
  ManualClock,
  createDatabase,
  createLogger,
  runMigrations,
  runPlatformMigrations,
  signIdentity,
} from '@ph/platform';
import { Outbox, outbox, type Envelope } from '@ph/platform/events';
import { closeInjected, createTestDatabase, inject, type TestDatabase } from '@ph/platform/testing';
import { and, eq, sql } from 'drizzle-orm';
import type { Express } from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { approveRun, buildAllocation, discardRun, requestRun } from './app.js';
import { generateCandidates, insertCandidates, insertCapacity, readDemand } from './load.js';
import { project } from './projections.js';
import {
  allocationJobs,
  publishAllocations,
  runAllocation,
  type AllocationDatabase,
  type WorkerDeps,
} from './runs.js';
import { allocCandidate, allocationRun, seatCounter, tables } from './schema.js';
import { MemorySnapshotStore } from './storage.js';

/**
 * Scenario 2 at test size (450 centres, 3 shifts, seats scaled down; about 30,000 candidates at 95% of the seats):
 * the same seed run twice gives the same seats; capacity and every accessibility need hold; a worker stopped mid-write
 * resumes to the same result. The full 9 lakh run is in scale.int.test.ts.
 */
const EXAM = 'EXAM-T';
const SECRET = 'internal-secret-for-tests';
const logger = createLogger({ service: 'allocation-test', level: 'silent' });
const catalog = demoCatalog({ examId: EXAM, centresPerDistrict: 5, seatScale: 0.1 });

interface Env {
  testDb: TestDatabase;
  database: AllocationDatabase;
  store: MemorySnapshotStore;
}

const clock = new ManualClock('2027-01-20T10:00:00Z');
const out = new Outbox({ producer: 'allocation', clock });
const envs: Env[] = [];

async function freshEnv(): Promise<Env> {
  const testDb = await createTestDatabase();
  const database = createDatabase({ url: testDb.url, tables, maxConnections: 6 });
  await runPlatformMigrations(database);
  await runMigrations(database, fileURLToPath(new URL('../drizzle', import.meta.url)));
  const env = { testDb, database, store: new MemorySnapshotStore() };
  envs.push(env);
  return env;
}

/** Capacity and the seeded candidates, inserted in the given order. */
async function seed(env: Env, order: 'forward' | 'reverse' = 'forward'): Promise<number> {
  await insertCapacity(env.database.pool, catalog);
  const demand = await readDemand(env.database.pool, EXAM);
  const seats = demand.districts.reduce((sum, d) => sum + d.seats, 0);
  const candidates = generateCandidates({
    examId: EXAM,
    candidates: Math.floor(seats * 0.95),
    seed: 42,
    ...demand,
  });
  await insertCandidates(
    env.database.pool,
    EXAM,
    order === 'reverse' ? [...candidates].reverse() : candidates,
  );
  return candidates.length;
}

const workerDeps = (env: Env, extra: Partial<WorkerDeps> = {}): WorkerDeps => ({
  database: env.database,
  clock,
  logger,
  outbox: out,
  store: env.store,
  chunkSize: 2_000,
  ...extra,
});

const newRun = (
  env: Env,
  verifyOnly = false,
  extra: { resolveExceptions?: boolean; runId?: string } = {},
) =>
  env.database.db.transaction((tx) =>
    requestRun(
      tx,
      { outbox: out, clock },
      { examId: EXAM, verifyOnly, requestedBy: 'test', ...extra },
    ),
  );
const resolutionRun = (env: Env) => newRun(env, false, { resolveExceptions: true });
const approve = (env: Env, id: string) =>
  env.database.db.transaction((tx) => approveRun(tx, { outbox: out, clock }, id, 'test'));

/** Seat counters agree with the active seats, and no centre-shift is over capacity (invariant 2). */
async function overCapacity(env: Env) {
  const { rows } = await env.database.pool.query<{ centre_shift_id: string }>(`
    SELECT s.centre_shift_id FROM seat_counter s
      LEFT JOIN (SELECT centre_shift_id,
                        count(*) FILTER (WHERE seat_kind = 'GENERAL') AS g,
                        count(*) FILTER (WHERE seat_kind <> 'GENERAL') AS gf,
                        count(*) FILTER (WHERE seat_kind = 'SCRIBE') AS sc
                   FROM allocation WHERE active GROUP BY centre_shift_id) a USING (centre_shift_id)
     WHERE coalesce(a.g, 0) <> s.used_general OR coalesce(a.gf, 0) <> s.used_ground_floor
        OR coalesce(a.sc, 0) <> s.used_scribe
        OR s.used_scribe > s.cap_scribe OR s.used_ground_floor + s.released_gf_to_general > s.cap_ground_floor
        OR s.used_general > s.cap_general + s.released_gf_to_general`);
  return rows;
}

const getRun = async (env: Env, id: string) =>
  (await env.database.db.select().from(allocationRun).where(eq(allocationRun.id, id)))[0]!;

/** One digest of every seat (candidate, centre-shift, kind) and every exception, independent of row order. */
async function digest(env: Env) {
  const { rows } = await env.database.pool.query<{
    seats: string;
    misses: string;
    counters: string;
  }>(`
    SELECT
      (SELECT md5(string_agg(candidate_id || ',' || centre_shift_id || ',' || seat_kind, ';' ORDER BY candidate_id))
         FROM allocation WHERE active) AS seats,
      (SELECT md5(string_agg(candidate_id || ',' || reason, ';' ORDER BY candidate_id)) FROM allocation_exception) AS misses,
      (SELECT md5(string_agg(centre_shift_id || ',' || used_general || ',' || used_ground_floor || ',' || used_scribe
                             || ',' || released_gf_to_general, ';' ORDER BY centre_shift_id)) FROM seat_counter) AS counters`);
  return rows[0]!;
}

afterAll(async () => {
  for (const env of envs) {
    await env.database.close();
    await env.testDb.drop();
  }
});

describe('Scenario 2: base allocation run (needs the Postgres container)', () => {
  let a: Env;
  let b: Env;
  let candidates: number;
  let runA: string;
  let api: Express;
  const controller = signIdentity({ userId: randomUUID(), role: 'CONTROLLER' }, SECRET);
  const boardAdmin = signIdentity({ userId: randomUUID(), role: 'BOARD_ADMIN' }, SECRET);

  beforeAll(async () => {
    [a, b] = await Promise.all([freshEnv(), freshEnv()]);
    candidates = await seed(a);
    await seed(b, 'reverse');
    api = buildAllocation({
      db: a.database.db,
      clock,
      logger,
      identitySecret: SECRET,
      outbox: out,
    });
  }, 60_000);

  afterAll(async () => {
    await closeInjected(api);
  });

  it('queues a base run for the controller only, and one base run per exam', async () => {
    const post = (headers: Record<string, string>, key = randomUUID()) =>
      inject(api, {
        method: 'POST',
        url: '/admin/allocation/runs',
        headers: { ...headers, 'idempotency-key': key },
        payload: { examId: EXAM },
      });
    expect((await post(boardAdmin)).statusCode).toBe(403);
    const key = randomUUID();
    const queued = await post(controller, key);
    expect(queued.statusCode).toBe(202);
    const body = queued.json<{ runId: string; status: string; runNo: number }>();
    expect(body).toMatchObject({ status: 'QUEUED', runNo: 1 });
    runA = body.runId;
    // The same request again is the same answer; a new one is refused.
    expect((await post(controller, key)).json()).toEqual(body);
    const again = await post(controller);
    expect(again.statusCode).toBe(409);
    expect(again.json<{ error: { code: string } }>().error.code).toBe('BASE_RUN_EXISTS');
    const job = await a.database.db
      .select()
      .from(outbox)
      .where(and(eq(outbox.eventType, 'RunAllocation'), eq(outbox.aggregateId, runA)));
    expect(job).toHaveLength(1);
    expect(job[0]!.jobQueue).toBe('allocation.runs');
  });

  it('gives the same seats on the same input, run twice in two databases (FR-ALLOC-005, invariant 3)', async () => {
    const started = performance.now();
    await runAllocation(workerDeps(a), runA);
    const elapsed = performance.now() - started;
    const runB = (await newRun(b)).id;
    await runAllocation(workerDeps(b), runB);

    const [ra, rb] = [await getRun(a, runA), await getRun(b, runB)];
    expect(ra.status).toBe('COMPUTED');
    expect(rb.status).toBe('COMPUTED');
    expect(ra.written).toBe(candidates);
    const [sa] = await a.database.pool
      .query('SELECT snapshot_hash FROM allocation_snapshot')
      .then((r) => r.rows as { snapshot_hash: Buffer }[]);
    const [sb] = await b.database.pool
      .query('SELECT snapshot_hash FROM allocation_snapshot')
      .then((r) => r.rows as { snapshot_hash: Buffer }[]);
    expect(sa!.snapshot_hash.equals(sb!.snapshot_hash)).toBe(true);
    expect(ra.resultHash!.equals(rb.resultHash!)).toBe(true);
    expect(await digest(a)).toEqual(await digest(b));
    // Fallbacks are normal at 95% utilisation, so every path of the search runs.
    const summary = ra.summary as { byRank: Record<string, number>; allocated: number };
    expect(summary.byRank.nearby).toBeGreaterThan(0);
    expect(summary.allocated + ra.exceptionCount!).toBe(candidates);
    process.stdout.write(
      `scenario 2 (test size): ${candidates} candidates allocated and written in ${Math.round(elapsed)} ms ${JSON.stringify(ra.summary)}\n`,
    );
  }, 120_000);

  it('never overfills a centre-shift and meets every accessibility need it seats (invariant 2, D-03)', async () => {
    const { rows: over } = await a.database.pool.query(`
      SELECT s.centre_shift_id FROM seat_counter s
        LEFT JOIN (SELECT centre_shift_id,
                          count(*) FILTER (WHERE seat_kind = 'GENERAL') AS g,
                          count(*) FILTER (WHERE seat_kind <> 'GENERAL') AS gf,
                          count(*) FILTER (WHERE seat_kind = 'SCRIBE') AS sc
                     FROM allocation WHERE active GROUP BY centre_shift_id) a USING (centre_shift_id)
       WHERE coalesce(a.g, 0) <> s.used_general OR coalesce(a.gf, 0) <> s.used_ground_floor
          OR coalesce(a.sc, 0) <> s.used_scribe
          OR s.used_scribe > s.cap_scribe OR s.used_ground_floor > s.cap_ground_floor
          OR s.used_general > s.cap_general + (s.cap_ground_floor - s.used_ground_floor)`);
    expect(over).toEqual([]);
    const { rows: wrongKind } = await a.database.pool.query(`
      SELECT c.candidate_id FROM alloc_candidate c JOIN allocation a USING (candidate_id)
       WHERE (c.needs_scribe AND a.seat_kind <> 'SCRIBE')
          OR (c.needs_ground_floor AND NOT c.needs_scribe AND a.seat_kind <> 'GROUND_FLOOR')
          OR (NOT c.needs_ground_floor AND a.seat_kind <> 'GENERAL')`);
    expect(wrongKind).toEqual([]);
    // Everyone is either seated once or listed once with the right reason.
    const { rows: accounted } = await a.database.pool.query<{ problems: string }>(`
      SELECT count(*) AS problems FROM alloc_candidate c
        LEFT JOIN allocation a ON a.candidate_id = c.candidate_id AND a.active
        LEFT JOIN allocation_exception e ON e.candidate_id = c.candidate_id
       WHERE (a.id IS NULL) = (e.candidate_id IS NULL)
          OR (e.reason = 'NO_ACCESSIBLE_SEAT') <> c.needs_ground_floor`);
    expect(Number(accounted[0]!.problems)).toBe(0);
  });

  it('lists unplaced candidates with reason codes and publishes one AllocationChanged per seat on approval', async () => {
    const exceptions = await inject(api, {
      url: `/admin/allocation/exceptions?examId=${EXAM}`,
      headers: boardAdmin,
    });
    const list = exceptions.json<{ items: { reason: string; applicationId: string }[] }>();
    const run = await getRun(a, runA);
    expect(list.items.length).toBe(Math.min(run.exceptionCount!, 500));
    expect(
      list.items.every((i) => ['NO_ACCESSIBLE_SEAT', 'NO_SEAT_IN_RANGE'].includes(i.reason)),
    ).toBe(true);

    const approve = () =>
      inject(api, {
        method: 'POST',
        url: `/admin/allocation/runs/${runA}/approve`,
        headers: { ...controller, 'idempotency-key': randomUUID() },
      });
    expect((await approve()).json<{ status: string }>().status).toBe('FINALISED');
    expect((await approve()).statusCode).toBe(200); // approving again changes nothing
    // Nothing goes out before approval; then one event per seat, once, even if the job runs twice.
    await publishAllocations(workerDeps(a, { publishBatch: 7_000 }), runA);
    await publishAllocations(workerDeps(a), runA);
    const [{ n }] = (await a.database.db
      .select({ n: sql<number>`count(*)::int` })
      .from(outbox)
      .where(eq(outbox.eventType, 'AllocationChanged'))) as [{ n: number }];
    expect(n).toBe(run.allocatedCount);
    const [sample] = await a.database.db
      .select()
      .from(outbox)
      .where(eq(outbox.eventType, 'AllocationChanged'))
      .limit(1);
    expect(sample!.payload).toMatchObject({
      examId: EXAM,
      runId: runA,
      active: true,
      allocationVersion: 1,
    });
    expect((await getRun(a, runA)).publishedAt).not.toBeNull();
  });

  it('treats a finalised run as settled: re-running it is a no-op, verifyOnly recomputes and matches (FR-ALLOC-007)', async () => {
    const before = await digest(a);
    const jobs = allocationJobs(workerDeps(a));
    await a.database.db.transaction((tx) =>
      jobs({ type: 'RunAllocation', payload: { runId: runA } } as Envelope, {
        tx,
        attempt: 1,
        gap: false,
      }),
    );
    expect(await digest(a)).toEqual(before);
    const verify = await newRun(a, true);
    expect(verify.verifyOf).toBe(runA);
    await runAllocation(workerDeps(a), verify.id);
    const checked = await getRun(a, verify.id);
    expect(checked.status).toBe('COMPUTED');
    expect(checked.error).toBeNull();
    expect(checked.resultHash!.equals((await getRun(a, runA)).resultHash!)).toBe(true);
    expect(await digest(a)).toEqual(before);
  }, 60_000);

  it('resumes a worker stopped mid-write and ends with the same seats (kill and resume)', async () => {
    const c = await freshEnv();
    await seed(c);
    const run = await newRun(c);
    let chunks = 0;
    let killedAt = 0;
    const dies = workerDeps(c, {
      onChunkCommitted: (written) => {
        if (++chunks < 3) return;
        killedAt = written;
        throw new Error('worker killed');
      },
    });
    await expect(runAllocation(dies, run.id)).rejects.toThrow('worker killed');
    const stopped = await getRun(c, run.id);
    expect(stopped.status).toBe('RUNNING');
    expect(killedAt).toBeGreaterThan(2_000);
    expect(stopped.written).toBe(killedAt);
    // What is committed so far is consistent: the counters match the rows written.
    const { rows } = await c.database.pool.query<{ rows: string; seats: string; claimed: string }>(
      `SELECT (SELECT count(*) FROM allocation) + (SELECT count(*) FROM allocation_exception) AS rows,
              (SELECT count(*) FROM allocation) AS seats,
              (SELECT sum(used_general + used_ground_floor) FROM seat_counter) AS claimed`,
    );
    expect(Number(rows[0]!.rows)).toBe(killedAt);
    expect(Number(rows[0]!.claimed)).toBe(Number(rows[0]!.seats));
    // A new worker (nothing kept in memory) picks the job up again: same snapshot, same hash, the rest written once.
    await runAllocation(workerDeps(c), run.id);
    const resumed = await getRun(c, run.id);
    expect(resumed.status).toBe('COMPUTED');
    expect(resumed.resultHash!.equals((await getRun(a, runA)).resultHash!)).toBe(true);
    expect(await digest(c)).toEqual(await digest(b));
    const [snapshots] = await c.database.pool
      .query('SELECT count(*)::int AS n FROM allocation_snapshot')
      .then((r) => r.rows as { n: number }[]);
    expect(snapshots!.n).toBe(1);
  }, 120_000);

  it('resolves every exception into the nearest free seat, the same way in both databases (FR-ALLOC-009)', async () => {
    const base = await getRun(a, runA);
    expect(base.exceptionCount).toBeGreaterThan(0);
    const post = (payload: object) =>
      inject(api, {
        method: 'POST',
        url: '/admin/allocation/runs',
        headers: { ...controller, 'idempotency-key': randomUUID() },
        payload: { examId: EXAM, ...payload },
      });
    expect((await post({ resolveExceptions: true, verifyOnly: true })).statusCode).toBe(422);
    const queued = await post({ resolveExceptions: true });
    expect(queued.statusCode).toBe(202);
    const delta = queued.json<{ runId: string; type: string; parentRunId: string }>();
    expect(delta).toMatchObject({ type: 'DELTA', parentRunId: runA });
    expect(
      (await post({ resolveExceptions: true })).json<{ error: { code: string } }>().error.code,
    ).toBe('RUN_IN_PROGRESS');
    await runAllocation(workerDeps(a), delta.runId);

    // The same in the second database: approve its base run, then resolve.
    const baseB = (await b.database.db.select().from(allocationRun))[0]!;
    await approve(b, baseB.id);
    const deltaB = await resolutionRun(b);
    await runAllocation(workerDeps(b), deltaB.id);

    const [da, db] = [await getRun(a, delta.runId), await getRun(b, deltaB.id)];
    expect(da.status).toBe('COMPUTED');
    expect(da.resultHash!.equals(db.resultHash!)).toBe(true);
    expect(await digest(a)).toEqual(await digest(b));
    expect(da.allocatedCount).toBe(base.exceptionCount);
    expect(da.exceptionCount).toBe(0);
    // Everyone now has exactly one active seat, every exception names the run that resolved it, nothing overfills.
    const { rows } = await a.database.pool.query<{ unseated: string; open: string }>(`
      SELECT (SELECT count(*) FROM alloc_candidate c WHERE NOT EXISTS
                (SELECT 1 FROM allocation x WHERE x.candidate_id = c.candidate_id AND x.active)) AS unseated,
             (SELECT count(*) FROM allocation_exception WHERE resolved_run_id IS NULL) AS open`);
    expect(rows[0]).toEqual({ unseated: '0', open: '0' });
    expect(await overCapacity(a)).toEqual([]);
    const summary = da.summary as { byDistance: Record<string, number> };
    expect(Object.keys(summary.byDistance).length).toBeGreaterThan(0);

    // Approved, each resolved candidate gets one AllocationChanged; a verifyOnly rerun gives the same hash.
    await approve(a, delta.runId);
    await publishAllocations(workerDeps(a), delta.runId);
    const resolved = await a.database.db
      .select()
      .from(outbox)
      .where(
        and(eq(outbox.eventType, 'AllocationChanged'), eq(outbox.aggregateType, 'Allocation')),
      );
    const fromDelta = resolved.filter(
      (e) => (e.payload as { runId: string }).runId === delta.runId,
    );
    expect(fromDelta).toHaveLength(base.exceptionCount!);
    expect(fromDelta[0]!.payload).toMatchObject({ reason: 'EXCEPTION_RESOLVED', active: true });
    const verify = await newRun(a, true, { runId: delta.runId });
    expect(verify).toMatchObject({ type: 'DELTA', verifyOf: delta.runId, parentRunId: runA });
    await runAllocation(workerDeps(a), verify.id);
    const checked = await getRun(a, verify.id);
    expect(checked.status).toBe('COMPUTED');
    expect(checked.resultHash!.equals(da.resultHash!)).toBe(true);
    // Nothing left to resolve: a new resolution run seats nobody.
    const empty = await resolutionRun(a);
    await runAllocation(workerDeps(a), empty.id);
    expect(await getRun(a, empty.id)).toMatchObject({ status: 'COMPUTED', total: 0 });
  }, 120_000);
});

describe('runs that cannot finish (they fail or are discarded, and the exam can run again)', () => {
  let env: Env;
  let api: Express;
  const controller = signIdentity({ userId: randomUUID(), role: 'CONTROLLER' }, SECRET);
  const deliver = (type: string, payload: object) =>
    env.database.db.transaction((tx) =>
      project({ outbox: out, clock })(
        { type, payload, aggregate: { type: 'X', id: randomUUID(), version: 1 } } as Envelope,
        {
          tx,
          attempt: 1,
          gap: false,
        },
      ),
    );
  /** Re-publishes a centre-shift as the catalog would, with a newer version. */
  const reconfigure = async (change: { cut?: boolean; status?: string }) => {
    const [row] = await env.database.db
      .select()
      .from(seatCounter)
      .orderBy(sql`cap_general - used_general DESC`)
      .limit(1);
    await deliver('CentreShiftConfigured', {
      centreShiftId: row!.centreShiftId,
      examId: EXAM,
      centreCode: row!.centreCode,
      districtCode: row!.districtCode,
      shiftId: row!.shiftId,
      generalSeats: row!.capGeneral - (change.cut ? 1 : 0),
      groundFloorSeats: row!.capGroundFloor,
      scribeSlots: row!.capScribe,
      status: change.status ?? 'ACTIVE',
      venue: {},
      version: row!.configVersion + 1,
    });
  };
  const nothingClaimed = async () => {
    const { rows } = await env.database.pool.query<{ claimed: string; rows: string }>(
      `SELECT (SELECT coalesce(sum(used_general + used_ground_floor + used_scribe + released_gf_to_general), 0)
                 FROM seat_counter) AS claimed,
              (SELECT count(*) FROM allocation) + (SELECT count(*) FROM allocation_exception) AS rows`,
    );
    return rows[0];
  };
  const discard = (id: string) =>
    inject(api, {
      method: 'POST',
      url: `/admin/allocation/runs/${id}/discard`,
      headers: { ...controller, 'idempotency-key': randomUUID() },
    });
  /** Stops in the middle of pass 2 to do `what`. */
  const midRun = (what: () => Promise<unknown>) => {
    let chunks = 0;
    return workerDeps(env, {
      onChunkCommitted: async () => {
        if (++chunks === 3) await what();
      },
    });
  };

  beforeAll(async () => {
    env = await freshEnv();
    await seed(env);
    api = buildAllocation({
      db: env.database.db,
      clock,
      logger,
      identitySecret: SECRET,
      outbox: out,
    });
  }, 60_000);

  afterAll(async () => {
    await closeInjected(api);
  });

  it('fails a run whose centre-shift capacity is cut mid-run, rolls it back, and allows a new base run', async () => {
    const run = await newRun(env);
    await runAllocation(
      midRun(() => reconfigure({ cut: true })),
      run.id,
    );
    const failed = await getRun(env, run.id);
    expect(failed.status).toBe('FAILED');
    expect(failed.error).toMatch(/^CONFIG_CHANGED/);
    expect(await nothingClaimed()).toEqual({ claimed: '0', rows: '0' });
    const again = await newRun(env);
    expect(again.status).toBe('QUEUED');
    await runAllocation(workerDeps(env), again.id);
    expect((await getRun(env, again.id)).status).toBe('COMPUTED');
    expect(await discard(again.id)).toMatchObject({ statusCode: 200 });
  }, 60_000);

  it('fails a run whose centre is cancelled mid-run', async () => {
    const run = await newRun(env);
    await runAllocation(
      midRun(() => reconfigure({ status: 'CANCELLED' })),
      run.id,
    );
    const failed = await getRun(env, run.id);
    expect(failed).toMatchObject({ status: 'FAILED', written: 0 });
    expect(failed.error).toMatch(/^CONFIG_CHANGED/);
    expect(await nothingClaimed()).toEqual({ claimed: '0', rows: '0' });
  }, 60_000);

  it('fails rather than retries when the database refuses a seat claim', async () => {
    // Every free seat taken behind the worker's back (capacities unchanged): the next claim breaks a seat check.
    const run = await newRun(env);
    await runAllocation(
      midRun(() =>
        env.database.pool.query(
          `UPDATE seat_counter SET used_general = cap_general + released_gf_to_general`,
        ),
      ),
      run.id,
    );
    const failed = await getRun(env, run.id);
    expect(failed.status).toBe('FAILED');
    expect(failed.error).toMatch(
      /^CAPACITY_CHECK_FAILED: seat claim refused by general_within_cap/,
    );
    expect(await nothingClaimed()).toEqual({ claimed: '0', rows: '0' });
  }, 60_000);

  it('lets the controller discard a running or computed run; a finalised one is refused', async () => {
    const running = await newRun(env);
    await runAllocation(
      midRun(() => env.database.db.transaction((tx) => discardRun(tx, running.id, 'controller'))),
      running.id,
    );
    expect(await getRun(env, running.id)).toMatchObject({ status: 'FAILED', written: 0 });
    expect((await getRun(env, running.id)).error).toMatch(/^DISCARDED/);
    expect(await nothingClaimed()).toEqual({ claimed: '0', rows: '0' });

    const computed = await newRun(env);
    await runAllocation(workerDeps(env), computed.id);
    const res = await discard(computed.id);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'FAILED' });
    expect((await discard(computed.id)).statusCode).toBe(200);
    expect(await nothingClaimed()).toEqual({ claimed: '0', rows: '0' });

    const kept = await newRun(env);
    await runAllocation(workerDeps(env), kept.id);
    await approve(env, kept.id);
    const refused = await discard(kept.id);
    expect(refused.statusCode).toBe(409);
    expect(refused.json<{ error: { code: string } }>().error.code).toBe('RUN_NOT_DISCARDABLE');
  }, 90_000);

  it("keeps the finalised base run's seats when a resolution run fails or is discarded", async () => {
    const before = await digest(env);
    const delta = await resolutionRun(env);
    await runAllocation(workerDeps(env), delta.id);
    expect((await getRun(env, delta.id)).allocatedCount).toBeGreaterThan(0);
    expect(await digest(env)).not.toEqual(before);
    expect((await discard(delta.id)).statusCode).toBe(200);
    // Counters back to the base run's claims (including released ground-floor seats taken back), exceptions open.
    expect(await digest(env)).toEqual(before);
    expect(await overCapacity(env)).toEqual([]);
    const { rows } = await env.database.pool.query<{ n: string }>(
      'SELECT count(*) AS n FROM allocation_exception WHERE resolved_run_id IS NOT NULL',
    );
    expect(rows[0]!.n).toBe('0');
    // And it can be run again.
    const retry = await resolutionRun(env);
    await runAllocation(workerDeps(env), retry.id);
    expect((await getRun(env, retry.id)).status).toBe('COMPUTED');
  }, 60_000);
});

describe('database guards (invariants 2 and 3)', () => {
  let env: Env;
  beforeAll(async () => {
    env = await freshEnv();
    await insertCapacity(env.database.pool, {
      examId: EXAM,
      proximity: {},
      centres: [
        {
          code: 'C1',
          districtCode: 'D01',
          shifts: [{ shiftId: 'S1', generalSeats: 1, groundFloorSeats: 1, scribeSlots: 1 }],
        },
      ],
    });
  });

  const claim = (set: string) =>
    env.database.pool.query(`UPDATE seat_counter SET ${set} WHERE centre_shift_id = 'C1:S1'`);

  it('refuses a seat claim beyond capacity, whatever the code does', async () => {
    await expect(claim('used_general = 2')).rejects.toThrow(/general_within_cap/);
    await expect(claim('used_scribe = 1')).rejects.toThrow(/scribe_within_ground_floor/);
    await expect(claim('used_ground_floor = 2')).rejects.toThrow(/ground_floor_within_cap/);
    // Releasing the unused ground-floor seat makes room for exactly one more general seat.
    await claim('released_gf_to_general = 1, used_general = 2');
    await expect(claim('used_ground_floor = 1')).rejects.toThrow(/ground_floor_within_cap/);
  });

  it('refuses two concurrent claims that together overfill (one wins, the counter stays within capacity)', async () => {
    await claim('used_general = 0, released_gf_to_general = 0');
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => claim('used_general = used_general + 1')),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const [row] = await env.database.db.select().from(seatCounter);
    expect(row!.usedGeneral).toBe(1);
  });

  it('allows one active seat per candidate per exam', async () => {
    const run = await newRun(env);
    const candidateId = randomUUID();
    const insert = (version: number, active: boolean) =>
      env.database.pool.query(
        `INSERT INTO allocation (id, run_id, candidate_id, exam_id, centre_shift_id, seat_kind, allocation_version, active)
         VALUES ($1, $2, $3, $4, 'C1:S1', 'GENERAL', $5, $6)`,
        [randomUUID(), run.id, candidateId, EXAM, version, active],
      );
    await insert(1, true);
    await expect(insert(2, true)).rejects.toThrow(/one_active_seat/);
    await insert(2, false);
    await expect(insert(2, false)).rejects.toThrow(/allocation_candidate_version/);
  });

  it('refuses approval of a run that is not computed', async () => {
    const [run] = await env.database.db.select().from(allocationRun);
    await expect(
      env.database.db.transaction((tx) => approveRun(tx, { outbox: out, clock }, run!.id, 'x')),
    ).rejects.toThrow(/cannot be approved/);
  });
});

describe('projections: eligible candidates and capacity from events', () => {
  let env: Env;
  const deliver = (type: string, payload: object, id = randomUUID()) =>
    env.database.db.transaction((tx) =>
      project({ outbox: out, clock })(
        { type, payload, aggregate: { type: 'X', id, version: 1 } } as Envelope,
        {
          tx,
          attempt: 1,
          gap: false,
        },
      ),
    );
  const submitted = (applicationId: string, candidateId: string) => ({
    applicationId,
    candidateId,
    examId: EXAM,
    submittedAt: '2026-12-01T10:00:00.000Z',
    districtPrefs: ['D01', 'D02', 'D03'],
    needsGroundFloor: false,
    needsScribe: true,
  });
  const settled = async (candidateId: string) =>
    (
      await env.database.db
        .select()
        .from(allocCandidate)
        .where(eq(allocCandidate.candidateId, candidateId))
    )[0];

  beforeAll(async () => {
    env = await freshEnv();
  });

  it('makes a candidate eligible once the exam fee is paid or waived, in either order', async () => {
    const [app1, cand1, app2, cand2] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await deliver('ApplicationSubmitted', submitted(app1, cand1));
    expect((await settled(cand1))!.feeSettled).toBe(false);
    await deliver('FeePaid', { sourceId: app1, kind: 'OBJECTION_FEE' });
    expect((await settled(cand1))!.feeSettled).toBe(false);
    await deliver('FeePaid', { sourceId: app1, kind: 'EXAM_FEE' });
    expect(await settled(cand1)).toMatchObject({
      feeSettled: true,
      needsScribe: true,
      needsGroundFloor: true,
    });
    // The waiver arrives before the application.
    await deliver('FeeWaived', { sourceId: app2 });
    await deliver('ApplicationSubmitted', submitted(app2, cand2));
    expect((await settled(cand2))!.feeSettled).toBe(true);
  });

  it('keeps the newest capacity version and the published proximity policy', async () => {
    const configured = (version: number, generalSeats: number) => ({
      centreShiftId: 'C9:S1',
      examId: EXAM,
      centreCode: 'C9',
      districtCode: 'D09',
      shiftId: 'S1',
      generalSeats,
      groundFloorSeats: 30,
      scribeSlots: 10,
      status: 'ACTIVE',
      venue: {},
      version,
    });
    await deliver('CentreShiftConfigured', configured(2, 500));
    await deliver('CentreShiftConfigured', configured(1, 900)); // older, ignored
    const [row] = await env.database.db
      .select()
      .from(seatCounter)
      .where(eq(seatCounter.centreShiftId, 'C9:S1'));
    expect(row).toMatchObject({
      capGeneral: 500,
      capGroundFloor: 30,
      capScribe: 10,
      configVersion: 2,
    });
    await deliver('ProximityPolicyPublished', { version: 1, policy: { D09: ['D08', 'D10'] } });
    const demand = await readDemand(env.database.pool, EXAM);
    expect(demand).toEqual({
      districts: [{ code: 'D09', seats: 530 }],
      proximity: { D09: ['D08', 'D10'] },
    });
  });

  it('dead-letters a malformed event instead of retrying it', async () => {
    await expect(deliver('ApplicationSubmitted', { applicationId: 'x' })).rejects.toThrow(
      /bad ApplicationSubmitted/,
    );
  });
});
