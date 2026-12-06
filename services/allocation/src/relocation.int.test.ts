import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  HttpError,
  ManualClock,
  createDatabase,
  createLogger,
  runMigrations,
  runPlatformMigrations,
  signIdentity,
} from '@ph/platform';
import { Outbox, outbox, type Envelope } from '@ph/platform/events';
import { closeInjected, createTestDatabase, inject, type TestDatabase } from '@ph/platform/testing';
import { and, eq } from 'drizzle-orm';
import type { Express } from 'express';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { approveRun, buildAllocation, discardRun, requestRun } from './app.js';
import { insertCandidates, insertCapacity, type LoadCandidate } from './load.js';
import { project } from './projections.js';
import {
  publishAllocations,
  runAllocation,
  type AllocationDatabase,
  type WorkerDeps,
} from './runs.js';
import { allocationRun, seatCounter, tables } from './schema.js';
import { MemorySnapshotStore } from './storage.js';

/**
 * Scenario 3 at sample size: 30 candidates seated in C1:S1 (district D1) and 30 others elsewhere. C1:S1 is cancelled:
 * a relocation run moves exactly those 30, in D-16 order, accessibility candidates first, and nothing else changes.
 * Free seats are set so every D-16 step is used and two candidates are left without a seat.
 */
const EXAM = 'EXAM-R';
const SECRET = 'internal-secret-for-tests';
const CANCELLED = 'C1:S1';
const logger = createLogger({ service: 'relocation-test', level: 'silent' });
const clock = new ManualClock('2027-02-11T10:00:00Z');
const out = new Outbox({ producer: 'allocation', clock });

const capacity = {
  examId: EXAM,
  proximity: { D1: ['D4'], D2: ['D1'], D3: ['D2'], D4: ['D1'] },
  centres: [
    // Cancelled: exactly 30 seats, filled by group A (28 general, one ground floor, one scribe).
    {
      code: 'C1',
      districtCode: 'D1',
      shifts: [{ shiftId: 'S1', generalSeats: 28, groundFloorSeats: 2, scribeSlots: 1 }],
    },
    // D-16 step 1 (same shift, same district) and step 2 (another shift, same district).
    {
      code: 'C2',
      districtCode: 'D1',
      shifts: [
        { shiftId: 'S1', generalSeats: 10, groundFloorSeats: 1, scribeSlots: 0 },
        { shiftId: 'S2', generalSeats: 8, groundFloorSeats: 1, scribeSlots: 1 },
      ],
    },
    // Group B's districts: D2 fills up, D3 keeps 4 seats (step 3, another preference).
    {
      code: 'C3',
      districtCode: 'D2',
      shifts: [{ shiftId: 'S1', generalSeats: 20, groundFloorSeats: 2, scribeSlots: 0 }],
    },
    {
      code: 'C5',
      districtCode: 'D3',
      shifts: [{ shiftId: 'S1', generalSeats: 12, groundFloorSeats: 0, scribeSlots: 0 }],
    },
    // Nearby D1 (step 4): 4 seats.
    {
      code: 'C4',
      districtCode: 'D4',
      shifts: [{ shiftId: 'S1', generalSeats: 4, groundFloorSeats: 0, scribeSlots: 0 }],
    },
  ],
};

const id = (group: number, i: number) =>
  `${String(group).padStart(8, '0')}-0000-4000-8000-${String(i).padStart(12, '0')}`;
const at = (n: number) => new Date(Date.parse('2026-11-01T00:00:00Z') + n * 60_000);
/** Group A: 30 candidates who want D1 (one needs a scribe, one a ground-floor seat); group B: 30 who want D2, D3. */
const groupA: LoadCandidate[] = Array.from({ length: 30 }, (_, i) => ({
  candidateId: id(1, i),
  applicationId: id(11, i),
  submittedAt: at(i),
  prefs: ['D1', 'D2', 'D3'],
  groundFloor: i === 5,
  scribe: i === 9,
}));
const groupB: LoadCandidate[] = Array.from({ length: 30 }, (_, i) => ({
  candidateId: id(2, i),
  applicationId: id(22, i),
  submittedAt: at(100 + i),
  prefs: ['D2', 'D3', 'D1'],
  groundFloor: false,
  scribe: false,
}));

interface Env {
  testDb: TestDatabase;
  database: AllocationDatabase;
  store: MemorySnapshotStore;
}
const envs: Env[] = [];

/** A database of its own, closed and dropped by `dropEnvs` (so a file of many tests holds few connections). */
async function freshEnv(): Promise<Env> {
  const testDb = await createTestDatabase();
  const database = createDatabase({ url: testDb.url, tables, maxConnections: 4 });
  await runPlatformMigrations(database);
  await runMigrations(database, fileURLToPath(new URL('../drizzle', import.meta.url)));
  await insertCapacity(database.pool, capacity);
  await insertCandidates(database.pool, EXAM, [...groupB, ...groupA]);
  const env = { testDb, database, store: new MemorySnapshotStore() };
  envs.push(env);
  return env;
}

async function dropEnvs(): Promise<void> {
  for (const env of envs.splice(0)) {
    await env.database.close();
    await env.testDb.drop();
  }
}

afterAll(dropEnvs);

const workerDeps = (env: Env, extra: Partial<WorkerDeps> = {}): WorkerDeps => ({
  database: env.database,
  clock,
  logger,
  outbox: out,
  store: env.store,
  chunkSize: 7,
  ...extra,
});
const getRun = async (env: Env, runId: string) =>
  (await env.database.db.select().from(allocationRun).where(eq(allocationRun.id, runId)))[0]!;
const approve = (env: Env, runId: string) =>
  env.database.db.transaction((tx) => approveRun(tx, { outbox: out, clock }, runId, 'controller'));

/** A finalised, published base run. */
async function baseRun(env: Env, finalise = true) {
  const run = await env.database.db.transaction((tx) =>
    requestRun(tx, { outbox: out, clock }, { examId: EXAM, requestedBy: 'test' }),
  );
  await runAllocation(workerDeps(env), run.id);
  if (finalise) {
    await approve(env, run.id);
    await publishAllocations(workerDeps(env), run.id);
  }
  return run;
}

const cancelled = (centreShiftIds = [CANCELLED]) => ({
  eventId: randomUUID(),
  type: 'CentreCancelled',
  payload: {
    examId: EXAM,
    centreCode: centreShiftIds[0]!.split(':')[0],
    centreShiftIds,
    reason: 'Building unsafe',
    effectiveAt: '2027-02-11T10:00:00Z',
  },
  aggregate: { type: 'Centre', id: `C1:${EXAM}`, version: 2 },
});
const deliver = (env: Env, envelope: object) =>
  env.database.db.transaction((tx) =>
    project({ outbox: out, clock })(envelope as Envelope, { tx, attempt: 1, gap: false }),
  );

/** Every allocation row, to compare before and after. */
async function rows(env: Env) {
  const { rows: all } = await env.database.pool.query<{
    id: string;
    candidate_id: string;
    centre_shift_id: string;
    seat_kind: string;
    allocation_version: number;
    active: boolean;
  }>(
    `SELECT id, candidate_id, centre_shift_id, seat_kind, allocation_version, active
       FROM allocation ORDER BY candidate_id, allocation_version`,
  );
  return all;
}

/** Seat counters agree with the active seats and stay within capacity (invariant 2). */
async function countersWrong(env: Env) {
  const { rows: bad } = await env.database.pool.query<{ centre_shift_id: string }>(`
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
  return bad;
}

interface Change {
  candidateId: string;
  allocationVersion: number;
  from: { centreShiftId: string; seatKind: string; allocationVersion: number } | null;
  to: { centreShiftId: string; seatKind: string } | null;
}

describe('Scenario 3: a centre-shift cancelled after the base run (sample: 30 moved, 30 not)', () => {
  let env: Env;
  let api: Express;
  const controller = signIdentity({ userId: randomUUID(), role: 'CONTROLLER' }, SECRET);
  let before: Awaited<ReturnType<typeof rows>>;
  let relocationId: string;

  beforeAll(async () => {
    env = await freshEnv();
    api = buildAllocation({
      db: env.database.db,
      clock,
      logger,
      identitySecret: SECRET,
      outbox: out,
    });
    await baseRun(env);
    before = await rows(env);
  }, 60_000);

  afterAll(async () => {
    await closeInjected(api);
  });

  it('seats group A in the shift to be cancelled and group B elsewhere', () => {
    const inCancelled = before.filter((r) => r.active && r.centre_shift_id === CANCELLED);
    expect(inCancelled.map((r) => r.candidate_id).sort()).toEqual(
      groupA.map((c) => c.candidateId).sort(),
    );
    expect(before).toHaveLength(60);
  });

  it('waits for the shift to be known, then marks it cancelled and queues one relocation run', async () => {
    await expect(deliver(env, cancelled(['C9:S1']))).rejects.toThrow(/does not know yet/);
    await deliver(env, cancelled());
    const [counter] = await env.database.db
      .select()
      .from(seatCounter)
      .where(eq(seatCounter.centreShiftId, CANCELLED));
    expect(counter!.status).toBe('CANCELLED');
    const runs = await env.database.db
      .select()
      .from(allocationRun)
      .where(and(eq(allocationRun.examId, EXAM), eq(allocationRun.type, 'DELTA')));
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      status: 'QUEUED',
      algorithmVersion: 'relocate-1',
      requestedBy: 'system:CentreCancelled',
    });
    expect(runs[0]!.cause).toMatchObject({
      centreCancelled: { centreShiftIds: [CANCELLED], reason: 'Building unsafe' },
    });
    relocationId = runs[0]!.id;
    const jobs = await env.database.db
      .select()
      .from(outbox)
      .where(and(eq(outbox.eventType, 'RunAllocation'), eq(outbox.aggregateId, relocationId)));
    expect(jobs).toHaveLength(1);
    // A later capacity change does not make the shift active again.
    await deliver(env, {
      eventId: randomUUID(),
      type: 'CentreShiftConfigured',
      payload: {
        centreShiftId: CANCELLED,
        examId: EXAM,
        centreCode: 'C1',
        districtCode: 'D1',
        shiftId: 'S1',
        generalSeats: 28,
        groundFloorSeats: 2,
        scribeSlots: 1,
        status: 'ACTIVE',
        version: 5,
      },
      aggregate: { type: 'CentreShift', id: CANCELLED, version: 5 },
    });
    const [still] = await env.database.db
      .select()
      .from(seatCounter)
      .where(eq(seatCounter.centreShiftId, CANCELLED));
    expect(still).toMatchObject({ status: 'CANCELLED', configVersion: 5 });
  });

  it('moves exactly the 30, in D-16 order with accessibility first; nobody else changes (diff = 30 rows)', async () => {
    await runAllocation(workerDeps(env), relocationId);
    const run = await getRun(env, relocationId);
    expect(run).toMatchObject({
      status: 'COMPUTED',
      total: 30,
      allocatedCount: 28,
      exceptionCount: 2,
    });
    expect(run.summary).toMatchObject({
      accessibilityCandidates: 2,
      byStep: {
        sameShiftSameDistrict: 11,
        otherShiftSameDistrict: 9,
        otherPreference: 4,
        nearby: 4,
      },
      exceptions: { NO_SEAT_IN_RANGE: 2, NO_ACCESSIBLE_SEAT: 0 },
    });

    const res = await inject(api, {
      url: `/admin/allocation/runs/${relocationId}/changes`,
      headers: controller,
    });
    expect(res.statusCode).toBe(200);
    const changes = res.json<{ items: Change[] }>().items;
    expect(changes.map((c) => c.candidateId).sort()).toEqual(
      groupA.map((c) => c.candidateId).sort(),
    );
    for (const c of changes) {
      expect(c.from).toMatchObject({ centreShiftId: CANCELLED, allocationVersion: 1 });
      expect(c.allocationVersion).toBe(2);
    }
    const to = (i: number) => changes.find((c) => c.candidateId === groupA[i]!.candidateId)!.to;
    // Accessibility first: the scribe candidate gets the only scribe slot left (another shift in D1), the
    // ground-floor candidate the ground-floor seat in the same shift, though both submitted after others.
    expect(to(9)).toEqual({ centreShiftId: 'C2:S2', seatKind: 'SCRIBE' });
    expect(to(5)).toEqual({ centreShiftId: 'C2:S1', seatKind: 'GROUND_FLOOR' });
    // General candidates in base order: same shift, other shift, other preference (D3), nearby (D4), then none.
    const general = groupA
      .map((c, i) => ({ c, i }))
      .filter(({ c }) => !c.groundFloor && !c.scribe)
      .map(({ i }) => to(i)?.centreShiftId ?? null);
    expect(general).toEqual([
      ...Array<string>(10).fill('C2:S1'),
      ...Array<string>(8).fill('C2:S2'),
      ...Array<string>(4).fill('C5:S1'),
      ...Array<string>(4).fill('C4:S1'),
      null,
      null,
    ]);

    // Group B's rows are untouched; group A's version-1 rows only lost `active`.
    const after = await rows(env);
    const bIds = new Set(groupB.map((c) => c.candidateId));
    expect(after.filter((r) => bIds.has(r.candidate_id))).toEqual(
      before.filter((r) => bIds.has(r.candidate_id)),
    );
    const changedOld = after.filter((r) => {
      const was = before.find((b) => b.id === r.id);
      return was && JSON.stringify(was) !== JSON.stringify(r);
    });
    expect(changedOld).toHaveLength(30);
    expect(changedOld.every((r) => r.centre_shift_id === CANCELLED && !r.active)).toBe(true);
    expect(after).toHaveLength(90);
    expect(await countersWrong(env)).toEqual([]);
    const [gone] = await env.database.db
      .select()
      .from(seatCounter)
      .where(eq(seatCounter.centreShiftId, CANCELLED));
    expect(gone).toMatchObject({ usedGeneral: 0, usedGroundFloor: 0, usedScribe: 0 });
  });

  it('publishes one AllocationChanged per moved candidate on approval: 28 new seats, 2 withdrawals', async () => {
    await approve(env, relocationId);
    await publishAllocations(workerDeps(env), relocationId);
    await publishAllocations(workerDeps(env), relocationId); // a duplicate job adds nothing
    const events = await env.database.db
      .select()
      .from(outbox)
      .where(eq(outbox.eventType, 'AllocationChanged'));
    const mine = events.filter((e) => (e.payload as { runId: string }).runId === relocationId);
    expect(mine).toHaveLength(30);
    const payloads = mine.map(
      (e) =>
        e.payload as {
          candidateId: string;
          allocationVersion: number;
          centreShiftId: string | null;
          active: boolean;
          reason: string;
        },
    );
    expect(new Set(payloads.map((p) => p.candidateId)).size).toBe(30);
    expect(
      payloads.every((p) => p.reason === 'CENTRE_CANCELLED' && p.allocationVersion === 2),
    ).toBe(true);
    const withdrawn = payloads.filter((p) => !p.active);
    expect(withdrawn.map((p) => p.candidateId).sort()).toEqual(
      [groupA[28]!.candidateId, groupA[29]!.candidateId].sort(),
    );
    expect(withdrawn.every((p) => p.centreShiftId === null)).toBe(true);
    // Only the base run's 60 and these 30.
    expect(events).toHaveLength(90);

    // The two without a seat are listed as exceptions of the relocation run.
    const exceptions = await inject(api, {
      url: `/admin/allocation/exceptions?examId=${EXAM}`,
      headers: controller,
    });
    expect(
      exceptions
        .json<{ items: { candidateId: string; runId: string; reason: string }[] }>()
        .items.map((i) => [i.candidateId, i.runId, i.reason]),
    ).toEqual(
      [groupA[28]!.candidateId, groupA[29]!.candidateId]
        .sort()
        .map((c) => [c, relocationId, 'NO_SEAT_IN_RANGE']),
    );
  });

  it('a later resolution run seats the two once seats free up, from version 3', async () => {
    await env.database.pool.query(
      `UPDATE seat_counter SET cap_general = cap_general + 2, config_version = config_version + 1
        WHERE centre_shift_id = 'C4:S1'`,
    );
    const run = await env.database.db.transaction((tx) =>
      requestRun(
        tx,
        { outbox: out, clock },
        { examId: EXAM, requestedBy: 'test', resolveExceptions: true },
      ),
    );
    await runAllocation(workerDeps(env), run.id);
    expect(await getRun(env, run.id)).toMatchObject({ status: 'COMPUTED', allocatedCount: 2 });
    const res = await inject(api, {
      url: `/admin/allocation/runs/${run.id}/changes`,
      headers: controller,
    });
    expect(res.json<{ items: Change[] }>().items).toEqual(
      [groupA[28]!.candidateId, groupA[29]!.candidateId].sort().map((candidateId) => ({
        candidateId,
        allocationVersion: 3,
        from: null,
        to: { centreShiftId: 'C4:S1', seatKind: 'GENERAL' },
      })),
    );
    expect(await countersWrong(env)).toEqual([]);
  });
});

describe('Scenario 3: discarding, asking again, and runs that cannot be approved', () => {
  afterEach(dropEnvs);

  it('a discarded relocation run gives the cancelled seats back; the controller asks for a new one', async () => {
    const env = await freshEnv();
    await baseRun(env);
    const before = await rows(env);
    await deliver(env, cancelled());
    const [queued] = await env.database.db
      .select()
      .from(allocationRun)
      .where(eq(allocationRun.type, 'DELTA'));
    await runAllocation(workerDeps(env), queued!.id);
    expect((await getRun(env, queued!.id)).status).toBe('COMPUTED');
    await env.database.db.transaction((tx) => discardRun(tx, queued!.id, 'controller'));
    expect(await rows(env)).toEqual(before);
    expect(await countersWrong(env)).toEqual([]);

    const again = await env.database.db.transaction((tx) =>
      requestRun(
        tx,
        { outbox: out, clock },
        { examId: EXAM, requestedBy: 'controller', relocateCancelled: true },
      ),
    );
    expect(again).toMatchObject({ type: 'DELTA', algorithmVersion: 'relocate-1' });
    await runAllocation(workerDeps(env), again.id);
    const second = await getRun(env, again.id);
    expect(second).toMatchObject({ status: 'COMPUTED', total: 30, allocatedCount: 28 });
    // Same snapshot content, same algorithm: the same result as the discarded run.
    expect(second.resultHash!.equals((await getRun(env, queued!.id)).resultHash!)).toBe(true);
  }, 60_000);

  it('a relocation run stopped mid-write resumes without writing anything twice', async () => {
    const env = await freshEnv();
    await baseRun(env);
    await deliver(env, cancelled());
    const [queued] = await env.database.db
      .select()
      .from(allocationRun)
      .where(eq(allocationRun.type, 'DELTA'));
    let chunks = 0;
    await expect(
      runAllocation(
        workerDeps(env, {
          onChunkCommitted: () => {
            if (++chunks === 2) throw new Error('worker killed');
          },
        }),
        queued!.id,
      ),
    ).rejects.toThrow('worker killed');
    // Pass 1 (the 2 accessibility candidates) is its own chunk, then 7 at a time.
    expect((await getRun(env, queued!.id)).written).toBe(9);
    await runAllocation(workerDeps(env), queued!.id);
    expect(await getRun(env, queued!.id)).toMatchObject({ status: 'COMPUTED', written: 30 });
    const { rows: perCandidate } = await env.database.pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM allocation WHERE run_id = $1 GROUP BY candidate_id HAVING count(*) > 1`,
      [queued!.id],
    );
    expect(perCandidate).toEqual([]);
    expect(await countersWrong(env)).toEqual([]);
  }, 60_000);

  it('before the base run is final: no relocation run, and a computed run with seats there cannot be approved', async () => {
    const env = await freshEnv();
    const base = await baseRun(env, false);
    await deliver(env, cancelled());
    expect(
      await env.database.db.select().from(allocationRun).where(eq(allocationRun.type, 'DELTA')),
    ).toEqual([]);
    const refused = await approve(env, base.id).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(HttpError);
    expect((refused as HttpError).code).toBe('CENTRE_CANCELLED');
    // Discarded and run again: the cancelled shift gets nobody (FR-CENT-002).
    await env.database.db.transaction((tx) => discardRun(tx, base.id, 'controller'));
    const rerun = await baseRun(env);
    expect((await getRun(env, rerun.id)).status).toBe('FINALISED');
    const { rows: there } = await env.database.pool.query(
      `SELECT 1 FROM allocation WHERE active AND centre_shift_id = $1`,
      [CANCELLED],
    );
    expect(there).toEqual([]);
  }, 60_000);
});

describe('Scenario 3: cancellations racing approvals, and one after another', () => {
  afterEach(dropEnvs);

  /** Waits until a session of this database waits on an advisory lock (the exam's run lock). */
  const lockWaiter = async (env: Env) => {
    for (let i = 0; i < 100; i++) {
      const { rows: waiting } = await env.database.pool.query<{ n: string }>(
        `SELECT count(*) AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = 'advisory'`,
      );
      if (Number(waiting[0]!.n) > 0) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('nobody waited for the exam run lock');
  };
  const gate = () => {
    let open!: () => void;
    let reached!: () => void;
    const opened = new Promise<void>((r) => (open = r));
    const arrived = new Promise<void>((r) => (reached = r));
    return { open, reached, opened, arrived };
  };
  const deltaRuns = (env: Env) =>
    env.database.db
      .select()
      .from(allocationRun)
      .where(and(eq(allocationRun.examId, EXAM), eq(allocationRun.type, 'DELTA')));

  it('a cancellation committing first: the approval waits for it and refuses the seats it took away', async () => {
    const env = await freshEnv();
    const base = await baseRun(env, false);
    const g = gate();
    const cancelling = env.database.db.transaction(async (tx) => {
      await project({ outbox: out, clock })(cancelled() as unknown as Envelope, {
        tx,
        attempt: 1,
        gap: false,
      });
      g.reached();
      await g.opened;
    });
    await g.arrived;
    const approving = approve(env, base.id).catch((err: unknown) => err);
    await lockWaiter(env);
    g.open();
    await cancelling;
    const refused = await approving;
    expect(refused).toBeInstanceOf(HttpError);
    expect((refused as HttpError).code).toBe('CENTRE_CANCELLED');
    expect((await getRun(env, base.id)).status).toBe('COMPUTED');
  }, 60_000);

  it('an approval committing first: the cancellation waits for it and its relocation run moves those seats', async () => {
    const env = await freshEnv();
    const base = await baseRun(env, false);
    const g = gate();
    const approving = env.database.db.transaction(async (tx) => {
      await approveRun(tx, { outbox: out, clock }, base.id, 'controller');
      g.reached();
      await g.opened;
    });
    await g.arrived;
    const cancelling = deliver(env, cancelled());
    await lockWaiter(env);
    g.open();
    await approving;
    await cancelling;
    const runs = await deltaRuns(env);
    expect(runs).toHaveLength(1);
    await publishAllocations(workerDeps(env), base.id);
    await runAllocation(workerDeps(env), runs[0]!.id);
    expect(await getRun(env, runs[0]!.id)).toMatchObject({ status: 'COMPUTED', total: 30 });
  }, 60_000);

  it('a second cancellation while the first relocation waits for approval: both groups move once', async () => {
    const env = await freshEnv();
    await baseRun(env);
    await deliver(env, cancelled());
    const [first] = await deltaRuns(env);
    await runAllocation(workerDeps(env), first!.id);
    expect((await getRun(env, first!.id)).status).toBe('COMPUTED');
    // Group B's district D2 is cancelled too, before the first run is approved.
    await deliver(env, cancelled(['C3:S1']));
    const second = (await deltaRuns(env)).find((r) => r.id !== first!.id)!;
    await runAllocation(workerDeps(env), second.id);
    // The base run seated group B's first 22 (in base order) in C3:S1, the rest in D3.
    const inD2 = groupB
      .slice(0, 22)
      .map((c) => c.candidateId)
      .sort();
    expect(await getRun(env, second.id)).toMatchObject({ status: 'COMPUTED', total: 22 });
    await approve(env, first!.id);
    await approve(env, second.id);
    await publishAllocations(workerDeps(env), first!.id);
    await publishAllocations(workerDeps(env), second.id);
    const { rows: moved } = await env.database.pool.query<{
      candidate_id: string;
      run_id: string;
      n: string;
    }>(
      `SELECT candidate_id, min(run_id::text) AS run_id, count(*) AS n FROM allocation
        WHERE run_id = ANY($1::uuid[]) GROUP BY candidate_id`,
      [[first!.id, second.id]],
    );
    expect(moved).toHaveLength(52);
    expect(moved.every((m) => m.n === '1')).toBe(true);
    const byRun = (id: string) =>
      moved
        .filter((m) => m.run_id === id)
        .map((m) => m.candidate_id)
        .sort();
    expect(byRun(first!.id)).toEqual(groupA.map((c) => c.candidateId).sort());
    expect(byRun(second.id)).toEqual(inD2);
    // Nobody is left in a cancelled shift, and every counter matches.
    const { rows: left } = await env.database.pool.query(
      `SELECT 1 FROM allocation a JOIN seat_counter s USING (centre_shift_id)
        WHERE a.active AND s.status = 'CANCELLED'`,
    );
    expect(left).toEqual([]);
    expect(await countersWrong(env)).toEqual([]);

    // A cancellation with nobody left to move: its run is finalised by itself and holds up nothing.
    await deliver(env, cancelled());
    const empty = (await deltaRuns(env)).find((r) => r.id !== first!.id && r.id !== second.id)!;
    await runAllocation(workerDeps(env), empty.id);
    expect(await getRun(env, empty.id)).toMatchObject({
      status: 'FINALISED',
      total: 0,
      approvedBy: 'system:nothing-to-move',
    });
    const resolution = await env.database.db.transaction((tx) =>
      requestRun(
        tx,
        { outbox: out, clock },
        { examId: EXAM, requestedBy: 'test', resolveExceptions: true },
      ),
    );
    expect(resolution.status).toBe('QUEUED');
  }, 60_000);
});
