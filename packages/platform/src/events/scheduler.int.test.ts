import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ManualClock } from '../clock.js';
import { createDatabase, runPlatformMigrations, type Database } from '../db.js';
import { HttpError } from '../http.js';
import { idempotent } from '../idempotency.js';
import { createTestDatabase, type TestDatabase } from '../testing.js';
import { Outbox } from './outbox.js';
import { Scheduler } from './scheduler.js';
import { idempotencyKey, outbox, scheduledJob } from './tables.js';

describe('scheduled jobs and idempotency keys (needs the Postgres container)', () => {
  let testDb: TestDatabase;
  let database: Database<Record<string, never>>;
  const clock = new ManualClock('2026-12-05T10:00:00Z');

  beforeAll(async () => {
    testDb = await createTestDatabase();
    database = createDatabase({ url: testDb.url, tables: {} });
    await runPlatformMigrations(database);
  });
  afterAll(async () => {
    await database?.close();
    await testDb?.drop();
  });

  it('releases a job once, only when the platform clock reaches its due time, even with several replicas', async () => {
    const out = new Outbox({ producer: 'test', clock });
    const replicas = [1, 2, 3].map(() => new Scheduler({ database, outbox: out, clock }));
    const job = {
      jobType: 'QueryOrderStatus',
      queue: 'payment.reconcile',
      dedupKey: 'reconcile:order:o-1:1',
      payload: { orderId: 'o-1' },
      dueAt: new Date('2026-12-05T10:02:00Z'),
    };
    expect(await database.db.transaction((tx) => replicas[0]!.schedule(tx, job))).toBe(true);
    expect(await database.db.transaction((tx) => replicas[1]!.schedule(tx, job))).toBe(false);

    expect(await replicas[0]!.releaseDue()).toBe(0);
    clock.advance(2 * 60_000);
    const released = await Promise.all(replicas.map((r) => r.releaseDue()));
    expect(released.reduce((a, b) => a + b)).toBe(1);

    const jobs = await database.db
      .select()
      .from(outbox)
      .where(eq(outbox.eventType, 'QueryOrderStatus'));
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ jobQueue: 'payment.reconcile', payload: { orderId: 'o-1' } });
    const [row] = await database.db.select().from(scheduledJob);
    expect(row?.releasedAt?.toISOString()).toBe('2026-12-05T10:02:00.000Z');
  });

  it('runs a request once per key, replays its response, refuses another body, and forgets failed attempts', async () => {
    let runs = 0;
    const call = (request: unknown, fail = false) =>
      database.db.transaction((tx) =>
        idempotent(tx, { scope: 'user-1', key: 'k-1', request, clock }, () => {
          runs += 1;
          if (fail) throw new HttpError(409, 'NOPE', 'nope');
          return Promise.resolve({ statusCode: 201, body: { orderId: `o-${runs}` } });
        }),
      );
    await expect(call({ a: 1 }, true)).rejects.toThrow('nope');
    expect(await database.db.select().from(idempotencyKey)).toEqual([]);

    const results = await Promise.all([call({ a: 1 }), call({ a: 1 }), call({ a: 1 })]);
    expect(new Set(results.map((r) => JSON.stringify(r)))).toEqual(
      new Set([JSON.stringify(results[0])]),
    );
    expect(results[0]).toEqual({ statusCode: 201, body: { orderId: 'o-2' } });
    expect(runs).toBe(2);
    await expect(call({ a: 2 })).rejects.toMatchObject({
      statusCode: 422,
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
  });
});
