import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  ManualClock,
  createDatabase,
  createLogger,
  runMigrations,
  runPlatformMigrations,
  signIdentity,
  type Database,
} from '@ph/platform';
import type { Envelope } from '@ph/platform/events';
import { closeInjected, createTestDatabase, inject, type TestDatabase } from '@ph/platform/testing';
import type { Express } from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildNotification } from './app.js';
import { project } from './projections.js';
import { tables } from './schema.js';

const SECRET = 'internal-secret-for-tests';
const logger = createLogger({ service: 'notification-test', level: 'silent' });

describe('notification: one notice per allocation version (needs the Postgres container)', () => {
  const clock = new ManualClock('2027-02-11T10:00:00Z');
  const handle = project({ clock, logger });
  let testDb: TestDatabase;
  let database: Database<typeof tables>;
  let app: Express;
  const controller = signIdentity({ userId: randomUUID(), role: 'CONTROLLER' }, SECRET);

  const changed = (
    candidateId: string,
    allocationVersion: number,
    extra: {
      active?: boolean;
      centreShiftId?: string | null;
      reason?: string;
      examId?: string;
    } = {},
  ) =>
    database.db.transaction((tx) =>
      handle(
        {
          eventId: randomUUID(),
          type: 'AllocationChanged',
          payload: {
            candidateId,
            examId: 'EXAM-N',
            allocationVersion,
            runId: randomUUID(),
            centreShiftId: 'C2:S1',
            seatKind: 'GENERAL',
            active: true,
            reason: 'CENTRE_CANCELLED',
            ...extra,
          },
          aggregate: { type: 'Allocation', id: candidateId, version: allocationVersion },
        } as unknown as Envelope,
        { tx, attempt: 1, gap: false },
      ),
    );
  const list = async (candidateId: string, headers: Record<string, string> = controller) =>
    inject(app, { url: `/admin/notifications?candidateId=${candidateId}`, headers });

  beforeAll(async () => {
    testDb = await createTestDatabase();
    database = createDatabase({ url: testDb.url, tables });
    await runPlatformMigrations(database);
    await runMigrations(database, fileURLToPath(new URL('../drizzle', import.meta.url)));
    app = buildNotification({ db: database.db, logger, clock, identitySecret: SECRET });
  });

  afterAll(async () => {
    await closeInjected(app);
    await database?.close();
    await testDb?.drop();
  });

  it('notifies a moved candidate once, however often the event arrives (FR-NOT-003)', async () => {
    const candidateId = randomUUID();
    await changed(candidateId, 1, { reason: 'BASE_RUN', centreShiftId: 'C1:S1' }); // told with the card instead
    await changed(candidateId, 2);
    await changed(candidateId, 2); // redelivered
    await changed(candidateId, 2); // and again, under another event id
    const res = await list(candidateId);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      items: [
        {
          id: `EXAM-N:${candidateId}:AllocationChanged:2`,
          type: 'SEAT_CHANGED',
          sourceVersion: '2',
          channel: 'LOG',
          data: {
            allocationVersion: 2,
            reason: 'CENTRE_CANCELLED',
            centreShiftId: 'C2:S1',
            seatKind: 'GENERAL',
          },
          createdAt: clock.now().toISOString(),
        },
      ],
    });
  });

  it('tells a candidate whose seat was withdrawn, and each later version once more', async () => {
    const candidateId = randomUUID();
    await changed(candidateId, 2, { active: false, centreShiftId: null });
    await changed(candidateId, 3, { reason: 'EXCEPTION_RESOLVED', centreShiftId: 'C4:S1' });
    await changed(candidateId, 2, { active: false, centreShiftId: null });
    const items = (await list(candidateId)).json<{
      items: { type: string; sourceVersion: string }[];
    }>().items;
    expect(items.map((i) => [i.type, i.sourceVersion])).toEqual([
      ['SEAT_WITHDRAWN', '2'],
      ['SEAT_CHANGED', '3'],
    ]);
  });

  it("keeps a candidate's exams apart, and skips a version older than one already told", async () => {
    const candidateId = randomUUID();
    await changed(candidateId, 2);
    await changed(candidateId, 2, { examId: 'EXAM-OTHER', centreShiftId: 'C7:S2' });
    await changed(candidateId, 4);
    await changed(candidateId, 3); // late: version 4 was already told
    const items = (await list(candidateId)).json<{ items: { id: string }[] }>().items;
    expect(items.map((i) => i.id).sort()).toEqual(
      [
        `EXAM-N:${candidateId}:AllocationChanged:2`,
        `EXAM-OTHER:${candidateId}:AllocationChanged:2`,
        `EXAM-N:${candidateId}:AllocationChanged:4`,
      ].sort(),
    );
  });

  it('is for the controller and board admins only, and refuses a bad event', async () => {
    const candidate = signIdentity(
      { userId: randomUUID(), role: 'CANDIDATE', candidateId: randomUUID() },
      SECRET,
    );
    expect((await list(randomUUID(), candidate)).statusCode).toBe(403);
    expect((await list('not-a-uuid')).statusCode).toBe(422);
    await expect(
      database.db.transaction((tx) =>
        handle(
          { type: 'AllocationChanged', payload: { candidateId: 'x' } } as unknown as Envelope,
          { tx, attempt: 1, gap: false },
        ),
      ),
    ).rejects.toThrow(/bad AllocationChanged/);
  });
});
