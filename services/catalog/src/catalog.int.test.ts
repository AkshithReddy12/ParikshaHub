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
import { Outbox, outbox } from '@ph/platform/events';
import { closeInjected, createTestDatabase, inject, type TestDatabase } from '@ph/platform/testing';
import { and, eq, sql } from 'drizzle-orm';
import type { Express } from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildCatalog, seedDemoCatalog } from './app.js';
import { demoCatalog } from './demo.js';
import { centreShift, configChange, tables } from './schema.js';

const SECRET = 'internal-secret-for-tests';
const EXAM = 'EXAM-2026';
const logger = createLogger({ service: 'catalog-test', level: 'silent' });

describe('catalog (needs the Postgres container)', () => {
  let testDb: TestDatabase;
  let database: Database<typeof tables>;
  let api: Express;
  const clock = new ManualClock('2026-12-05T10:00:00Z');
  const out = new Outbox({ producer: 'catalog', clock });
  const admin = signIdentity({ userId: randomUUID(), role: 'BOARD_ADMIN' }, SECRET);

  const send = (
    method: string,
    url: string,
    payload?: unknown,
    headers: Record<string, string> = {},
  ) =>
    inject(api, {
      method,
      url,
      headers: { ...admin, 'idempotency-key': randomUUID(), ...headers },
      ...(payload === undefined ? {} : { payload }),
    });
  const events = async (type: string, aggregateId?: string) =>
    database.db
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.eventType, type),
          ...(aggregateId ? [eq(outbox.aggregateId, aggregateId)] : []),
        ),
      );

  beforeAll(async () => {
    testDb = await createTestDatabase();
    database = createDatabase({ url: testDb.url, tables });
    await runPlatformMigrations(database);
    await runMigrations(database, fileURLToPath(new URL('../drizzle', import.meta.url)));
    api = buildCatalog({ db: database.db, clock, logger, identitySecret: SECRET, outbox: out });
  });

  afterAll(async () => {
    await closeInjected(api);
    await database?.close();
    await testDb?.drop();
  });

  it('seeds the demo exam once: 30 districts, 450 centres, 3 shifts, D-03 accessible seats, all published', async () => {
    const catalog = demoCatalog({ examId: EXAM });
    expect(await seedDemoCatalog(database.db, out, catalog)).toBe(true);
    expect(await seedDemoCatalog(database.db, out, catalog)).toBe(false);
    const rows = await database.db.select().from(centreShift);
    expect(rows).toHaveLength(1_350);
    for (const r of rows) {
      expect(r.generalSeats + r.groundFloorSeats).toBeGreaterThanOrEqual(200);
      expect(r.generalSeats + r.groundFloorSeats).toBeLessThanOrEqual(1_200);
      expect(r).toMatchObject({ groundFloorSeats: 30, scribeSlots: 10, status: 'ACTIVE' });
    }
    const configured = await events('CentreShiftConfigured');
    expect(configured).toHaveLength(1_350);
    expect(configured[0]!.payload).toMatchObject({
      examId: EXAM,
      groundFloorSeats: 30,
      scribeSlots: 10,
      venue: { startsAt: expect.any(String) as unknown },
    });
    const [policy] = await events('ProximityPolicyPublished');
    expect((policy!.payload as { policy: Record<string, string[]> }).policy.D01).toEqual([
      'D02',
      'D30',
      'D03',
      'D29',
    ]);
  });

  it('is for board administrators only', async () => {
    const candidate = signIdentity(
      { userId: randomUUID(), role: 'CANDIDATE', candidateId: randomUUID() },
      SECRET,
    );
    expect(
      (await inject(api, { url: '/admin/catalog/districts', headers: candidate })).statusCode,
    ).toBe(403);
    expect((await inject(api, { url: '/admin/catalog/districts' })).statusCode).toBe(401);
    const list = await inject(api, { url: '/admin/catalog/districts', headers: admin });
    expect(list.json<unknown[]>()).toHaveLength(30);
  });

  it('validates capacity (FR-CENT-002) and refuses unknown districts and shifts', async () => {
    const centre = (shifts: object[], districtCode = 'D01') =>
      send('PUT', '/admin/catalog/centres/C9901', {
        districtCode,
        name: 'New school',
        address: '1 Road',
        shifts,
      });
    const ok = { shiftId: 'S1', generalSeats: 470, groundFloorSeats: 30, scribeSlots: 10 };
    expect((await centre([{ ...ok, generalSeats: 100 }])).statusCode).toBe(422); // 130 < 200
    expect((await centre([{ ...ok, generalSeats: 1_200 }])).statusCode).toBe(422); // > 1,200
    expect((await centre([{ ...ok, scribeSlots: 31 }])).statusCode).toBe(422);
    expect((await centre([{ ...ok, generalSeats: -1 }])).statusCode).toBe(422);
    expect((await centre([ok, ok])).statusCode).toBe(422);
    expect((await centre([ok], 'D99')).statusCode).toBe(422);
    expect((await centre([{ ...ok, shiftId: 'S9' }])).statusCode).toBe(422);
    const created = await centre([ok]);
    expect(created.statusCode).toBe(200);
    expect(created.json()).toMatchObject({
      code: 'C9901',
      version: 1,
      shifts: [{ shiftId: 'S1', version: 1 }],
    });
  });

  it('versions and audits a capacity change and publishes it; a stale If-Match is refused', async () => {
    const change = (generalSeats: number, ifMatch?: string) =>
      send(
        'PUT',
        '/admin/catalog/centres/C0101',
        {
          districtCode: 'D01',
          name: 'Government School 1, District 1',
          address: '1 School Road, District 1',
          shifts: [{ shiftId: 'S2', generalSeats, groundFloorSeats: 30, scribeSlots: 10 }],
        },
        ifMatch ? { 'if-match': ifMatch } : {},
      );
    expect((await change(400, '"7"')).statusCode).toBe(409);
    const saved = await change(400, '"1"');
    expect(saved.statusCode).toBe(200);
    const s2 = saved.json<{
      shifts: { shiftId: string; generalSeats: number; version: number }[];
    }>().shifts;
    expect(s2.find((s) => s.shiftId === 'S2')).toMatchObject({ generalSeats: 400, version: 2 });
    expect(s2.find((s) => s.shiftId === 'S1')).toMatchObject({ version: 1 }); // untouched
    const published = await events('CentreShiftConfigured', 'C0101:S2');
    expect(
      published.map((e) => (e.payload as { generalSeats: number; version: number }).version),
    ).toEqual([1, 2]);
    // The same capacity again changes nothing.
    await change(400);
    expect(await events('CentreShiftConfigured', 'C0101:S2')).toHaveLength(2);
    const audit = await database.db
      .select()
      .from(configChange)
      .where(eq(configChange.entityId, 'C0101:S2'));
    expect(audit).toHaveLength(1);
    await expect(database.db.execute(sql`DELETE FROM config_change`)).rejects.toThrow();
  });

  it('publishes proximity policies as new immutable versions (FR-CENT-005)', async () => {
    const districts = (await inject(api, { url: '/admin/catalog/districts', headers: admin })).json<
      { code: string }[]
    >();
    const policy = Object.fromEntries(districts.map((d) => [d.code, [] as string[]]));
    expect(
      (await send('POST', '/admin/catalog/proximity-policies', { policy: { D01: ['D02'] } }))
        .statusCode,
    ).toBe(422);
    expect(
      (
        await send('POST', '/admin/catalog/proximity-policies', {
          policy: { ...policy, D01: ['D01'] },
        })
      ).statusCode,
    ).toBe(422);
    expect(
      (
        await send('POST', '/admin/catalog/proximity-policies', {
          policy: { ...policy, D01: ['X1'] },
        })
      ).statusCode,
    ).toBe(422);
    const created = await send('POST', '/admin/catalog/proximity-policies', {
      policy: { ...policy, D01: ['D05', 'D02'] },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ version: 2 });
    const versions = await inject(api, {
      url: '/admin/catalog/proximity-policies',
      headers: admin,
    });
    expect(versions.json<{ version: number }[]>().map((v) => v.version)).toEqual([1, 2]);
    expect(await events('ProximityPolicyPublished')).toHaveLength(2);

    // Made from an older version (another admin published meanwhile): refused, nothing published.
    const stale = await send('POST', '/admin/catalog/proximity-policies', {
      policy: { ...policy, D01: ['D02'] },
      baseVersion: 1,
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json<{ error: { code: string; message: string } }>().error).toMatchObject({
      code: 'VERSION_CONFLICT',
      message: expect.stringMatching(/version 2 is the latest, not 1/) as unknown,
    });
    const fresh = await send('POST', '/admin/catalog/proximity-policies', {
      policy: { ...policy, D01: ['D02'] },
      baseVersion: 2,
    });
    expect(fresh.statusCode).toBe(201);
    expect(fresh.json()).toMatchObject({ version: 3 });
    expect(await events('ProximityPolicyPublished')).toHaveLength(3);
  });

  it('re-publishes every centre-shift of a shift whose times change', async () => {
    const [s1] = (
      await inject(api, { url: `/admin/catalog/shifts?examId=${EXAM}`, headers: admin })
    ).json<
      {
        id: string;
        startsAt: string;
        reportingAt: string;
        gateClosesAt: string;
        paperId: string;
        examId: string;
      }[]
    >();
    const later = (iso: string) => new Date(Date.parse(iso) + 30 * 60_000).toISOString();
    const before = (await events('CentreShiftConfigured')).length;
    const saved = await send('PUT', '/admin/catalog/shifts', [
      {
        ...s1!,
        startsAt: later(s1!.startsAt),
        reportingAt: later(s1!.reportingAt),
        gateClosesAt: later(s1!.gateClosesAt),
      },
    ]);
    expect(saved.statusCode).toBe(200);
    // 450 demo centres plus C9901, each with an S1.
    expect((await events('CentreShiftConfigured')).length - before).toBe(451);
    const bad = await send('PUT', '/admin/catalog/shifts', [
      { ...s1!, gateClosesAt: s1!.reportingAt },
    ]);
    expect(bad.statusCode).toBe(422);
  });

  it('cancels a centre or some of its shifts once (FR-CENT-003); cancelling again emits nothing', async () => {
    const cancel = (centreCode: string, body: object, key = randomUUID()) =>
      send('POST', `/admin/centres/${centreCode}/cancel`, body, { 'idempotency-key': key });
    expect((await cancel('C0202', {})).statusCode).toBe(422); // a reason is required
    expect((await cancel('C0202', { shiftIds: ['S9'], reason: 'x' })).statusCode).toBe(422);
    expect((await cancel('C9999', { reason: 'x' })).statusCode).toBe(404);
    const candidate = signIdentity(
      { userId: randomUUID(), role: 'CANDIDATE', candidateId: randomUUID() },
      SECRET,
    );
    const forbidden = await inject(api, {
      method: 'POST',
      url: '/admin/centres/C0202/cancel',
      headers: { ...candidate, 'idempotency-key': randomUUID() },
      payload: { reason: 'x' },
    });
    expect(forbidden.statusCode).toBe(403);

    const key = randomUUID();
    const first = await cancel('C0202', { shiftIds: ['S2'], reason: 'Building unsafe' }, key);
    expect(first.statusCode).toBe(202);
    expect(first.json()).toEqual({
      centreCode: 'C0202',
      cancelled: ['C0202:S2'],
      alreadyCancelled: [],
    });
    // The same request again (same key) answers the same; a new request for the same shift changes nothing.
    expect(
      (await cancel('C0202', { shiftIds: ['S2'], reason: 'Building unsafe' }, key)).json(),
    ).toEqual(first.json());
    expect((await cancel('C0202', { shiftIds: ['S2'], reason: 'again' })).json()).toEqual({
      centreCode: 'C0202',
      cancelled: [],
      alreadyCancelled: ['C0202:S2'],
    });
    const cancelledEvents = await events('CentreCancelled');
    expect(cancelledEvents).toHaveLength(1);
    expect(cancelledEvents[0]!.payload).toEqual({
      examId: EXAM,
      centreCode: 'C0202',
      centreShiftIds: ['C0202:S2'],
      reason: 'Building unsafe',
      effectiveAt: clock.now().toISOString(),
    });
    // The shift is re-published CANCELLED with its next version; the other shifts are untouched.
    const published = await events('CentreShiftConfigured', 'C0202:S2');
    expect(
      published.map((e) => e.payload as { status: string; version: number }).at(-1),
    ).toMatchObject({ status: 'CANCELLED', version: 2 });
    const rows = await database.db
      .select()
      .from(centreShift)
      .where(eq(centreShift.centreCode, 'C0202'));
    expect(rows.map((r) => [r.shiftId, r.status]).sort()).toEqual([
      ['S1', 'ACTIVE'],
      ['S2', 'CANCELLED'],
      ['S3', 'ACTIVE'],
    ]);
    // A capacity change later keeps it cancelled.
    const saved = await send('PUT', '/admin/catalog/centres/C0202', {
      districtCode: 'D02',
      name: 'Government School 2, District 2',
      address: '2 School Road, District 2',
      shifts: [{ shiftId: 'S2', generalSeats: 300, groundFloorSeats: 30, scribeSlots: 10 }],
    });
    expect(saved.json<{ shifts: { shiftId: string; status: string }[] }>().shifts).toContainEqual(
      expect.objectContaining({ shiftId: 'S2', status: 'CANCELLED' }),
    );

    // A cancellation in the future is refused: it takes effect when it is made.
    const future = await cancel('C0202', {
      reason: 'Flood',
      effectiveAt: '2027-02-11T09:00:00+05:30',
    });
    expect(future.statusCode).toBe(422);

    // The whole centre: the remaining shifts, in one event.
    const all = await cancel('C0202', {
      reason: 'Flood',
      effectiveAt: '2026-12-05T09:00:00+05:30',
    });
    expect(all.json()).toEqual({
      centreCode: 'C0202',
      cancelled: ['C0202:S1', 'C0202:S3'],
      alreadyCancelled: ['C0202:S2'],
    });
    expect((await events('CentreCancelled')).map((e) => e.payload)).toContainEqual(
      expect.objectContaining({
        centreShiftIds: ['C0202:S1', 'C0202:S3'],
        effectiveAt: '2026-12-05T09:00:00+05:30',
      }),
    );
    const audit = await database.db
      .select()
      .from(configChange)
      .where(eq(configChange.entityId, 'C0202:S1'));
    expect(audit.at(-1)!.body).toEqual({ status: 'CANCELLED', reason: 'Flood' });
  });

  it('refuses to cancel a shift that has started', async () => {
    const later = new ManualClock('2027-03-01T00:00:00Z');
    const lateApi = buildCatalog({
      db: database.db,
      clock: later,
      logger,
      identitySecret: SECRET,
      outbox: out,
    });
    const res = await inject(lateApi, {
      method: 'POST',
      url: '/admin/centres/C0303/cancel',
      headers: { ...admin, 'idempotency-key': randomUUID() },
      payload: { shiftIds: ['S1'], reason: 'too late' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('SHIFT_STARTED');
    await closeInjected(lateApi);
  });

  it('lists centres by district with their per-shift capacity', async () => {
    const res = await inject(api, { url: '/admin/catalog/centres?district=D02', headers: admin });
    const centres = res.json<{ code: string; shifts: unknown[] }[]>();
    expect(centres).toHaveLength(15);
    expect(centres.every((c) => c.shifts.length === 3)).toBe(true);
  });
});
