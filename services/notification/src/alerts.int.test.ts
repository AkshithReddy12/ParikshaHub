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

interface AlertSheet {
  sheetId: string;
  scanNo: number;
  sheetKey: string;
  reason: string;
  resolvedAt: string | null;
}
interface Alert {
  id: string;
  kind: string;
  hubId: string;
  batchId: string;
  status: 'OPEN' | 'RESOLVED';
  openSheets: number;
  sheets: AlertSheet[];
  resolvedAt: string | null;
  acknowledgedBy: string | null;
  acknowledgedAt: string | null;
}

/**
 * Scenario 16, the alert side (FR-SCAN-005): scanning's SheetQuarantined and SheetQuarantineCleared events, as the
 * ingest worker writes them, become one alert per hub and batch that names each sheet, and resolve with the rescans.
 */
describe('operator alerts for quarantined sheets (needs the Postgres container)', () => {
  const clock = new ManualClock('2027-02-14T12:00:00Z');
  const handle = project({ clock, logger });
  let testDb: TestDatabase;
  let database: Database<typeof tables>;
  let app: Express;
  const controllerId = randomUUID();
  const controller = signIdentity({ userId: controllerId, role: 'CONTROLLER' }, SECRET);
  const admin = signIdentity({ userId: randomUUID(), role: 'BOARD_ADMIN' }, SECRET);

  const deliver = (type: string, sheetId: string, scanNo: number, payload: object) =>
    database.db.transaction((tx) =>
      handle(
        {
          eventId: randomUUID(),
          type,
          payload,
          aggregate: { type: 'AnswerSheet', id: sheetId, version: scanNo },
        } as unknown as Envelope,
        { tx, attempt: 1, gap: false },
      ),
    );
  const quarantine = (
    sheetId: string,
    scanNo: number,
    batchId: string,
    sheetKey: string,
    reason = 'UNDECODABLE: not a PNG',
    hubId = 'HUB-07',
  ) =>
    deliver('SheetQuarantined', sheetId, scanNo, {
      hubId,
      batchId,
      sheetKey,
      reason,
      objectKey: `sheets/${sheetKey}/${scanNo}`,
    });
  const clear = (sheetId: string, scanNo: number, batchId: string, sheetKey: string) =>
    deliver('SheetQuarantineCleared', sheetId, scanNo, { hubId: 'HUB-07', batchId, sheetKey });

  const alerts = async (query = '', headers: Record<string, string> = controller) =>
    inject(app, { url: `/admin/alerts${query}`, headers });
  const alertFor = async (batchId: string) => {
    const res = await alerts(`?batchId=${batchId}`);
    expect(res.statusCode).toBe(200);
    const items = res.json<{ items: Alert[] }>().items;
    expect(items.length).toBeLessThanOrEqual(1);
    return items[0];
  };
  const ack = (alertId: string, headers: Record<string, string> = controller) =>
    inject(app, { method: 'POST', url: `/admin/alerts/${alertId}/ack`, headers });

  beforeAll(async () => {
    testDb = await createTestDatabase();
    database = createDatabase({ url: testDb.url, tables, maxConnections: 4 });
    await runPlatformMigrations(database);
    await runMigrations(database, fileURLToPath(new URL('../drizzle', import.meta.url)));
    app = buildNotification({ db: database.db, logger, clock, identitySecret: SECRET });
  });

  afterAll(async () => {
    await closeInjected(app);
    await database?.close();
    await testDb?.drop();
  });

  const batch = () => `B-${randomUUID().slice(0, 8)}`;
  const key = (roll: number) => `EXAM-16:S1:R${String(roll).padStart(9, '0')}:1`;

  it('raises one alert per hub and batch, naming each sheet once however often its event arrives', async () => {
    const b = batch();
    const [s1, s2] = [randomUUID(), randomUUID()];
    await quarantine(s1, 1, b, key(10), 'CHECKSUM_MISMATCH');
    await quarantine(s2, 1, b, key(21), 'UNDECODABLE: truncated');
    await quarantine(s1, 1, b, key(10), 'CHECKSUM_MISMATCH'); // redelivered under a new event id
    await quarantine(s2, 1, b, key(21), 'UNDECODABLE: truncated');

    const alert = await alertFor(b);
    expect(alert).toMatchObject({
      kind: 'SHEET_QUARANTINED',
      hubId: 'HUB-07',
      batchId: b,
      status: 'OPEN',
      openSheets: 2,
      resolvedAt: null,
      acknowledgedBy: null,
    });
    expect(alert!.sheets.map((s) => [s.sheetKey, s.reason]).sort()).toEqual([
      [key(10), 'CHECKSUM_MISMATCH'],
      [key(21), 'UNDECODABLE: truncated'],
    ]);
    // Another batch of the same hub is its own alert.
    const other = batch();
    await quarantine(randomUUID(), 1, other, key(30));
    expect((await alertFor(other))!.id).not.toBe(alert!.id);
  });

  it('resolves when every sheet on it is rescanned and accepted, not before', async () => {
    const b = batch();
    const rescans = batch();
    const [s1, s2] = [randomUUID(), randomUUID()];
    await quarantine(s1, 1, b, key(40));
    await quarantine(s2, 1, b, key(41));
    clock.advance(60_000);
    await clear(s1, 2, rescans, key(40));
    expect(await alertFor(b)).toMatchObject({ status: 'OPEN', openSheets: 1 });
    clock.advance(60_000);
    await clear(s2, 2, rescans, key(41));
    await clear(s2, 2, rescans, key(41)); // redelivered
    const done = await alertFor(b);
    expect(done).toMatchObject({
      status: 'RESOLVED',
      openSheets: 0,
      resolvedAt: clock.now().toISOString(),
    });
    expect(done!.sheets.every((s) => s.resolvedAt !== null)).toBe(true);
    // The rescan batch raised nothing.
    expect(await alertFor(rescans)).toBeUndefined();
    // Resolved alerts drop off the work list.
    const open = (await alerts('?status=OPEN&hubId=HUB-07')).json<{ items: Alert[] }>().items;
    expect(open.map((a) => a.batchId)).not.toContain(b);
    expect(open.every((a) => a.status === 'OPEN' && a.hubId === 'HUB-07')).toBe(true);
  });

  it('files a quarantine that arrives after the rescan that cleared it as already resolved', async () => {
    const b = batch();
    const s = randomUUID();
    await clear(s, 2, batch(), key(50));
    await quarantine(s, 1, b, key(50));
    expect(await alertFor(b)).toMatchObject({ status: 'RESOLVED', openSheets: 0 });
  });

  it('keeps a rescan that is quarantined again open until a later scan is accepted', async () => {
    const [first, second] = [batch(), batch()];
    const s = randomUUID();
    await quarantine(s, 1, first, key(60));
    await quarantine(s, 2, second, key(60), 'CHECKSUM_MISMATCH'); // the rescan was bad too
    await clear(s, 2, second, key(60)); // a stale clear for scan 2 itself resolves scan 1 only
    expect(await alertFor(first)).toMatchObject({ status: 'RESOLVED' });
    expect(await alertFor(second)).toMatchObject({ status: 'OPEN', openSheets: 1 });
    await clear(s, 3, batch(), key(60));
    expect(await alertFor(second)).toMatchObject({ status: 'RESOLVED' });
  });

  it('never loses a clear that races the quarantine of the same sheet', async () => {
    for (let i = 0; i < 5; i++) {
      const b = batch();
      const s = randomUUID();
      await Promise.all([quarantine(s, 1, b, key(70 + i)), clear(s, 2, batch(), key(70 + i))]);
      expect(await alertFor(b)).toMatchObject({ status: 'RESOLVED', openSheets: 0 });
    }
  });

  it('stays open when one sheet is cleared while another of the batch is being quarantined', async () => {
    for (let i = 0; i < 8; i++) {
      const b = batch();
      const [y, x] = [randomUUID(), randomUUID()];
      await quarantine(y, 1, b, key(90 + 2 * i));
      await Promise.all([
        quarantine(x, 1, b, key(91 + 2 * i)),
        clear(y, 2, batch(), key(90 + 2 * i)),
      ]);
      expect(await alertFor(b)).toMatchObject({ status: 'OPEN', openSheets: 1 });
    }
  });

  it('records who acknowledged it, and opens it again for a sheet that arrives later', async () => {
    const b = batch();
    const s1 = randomUUID();
    await quarantine(s1, 1, b, key(80));
    const { id } = (await alertFor(b))!;
    clock.advance(1_000);
    const first = await ack(id);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({
      acknowledgedBy: controllerId,
      acknowledgedAt: clock.now().toISOString(),
      status: 'OPEN',
    });
    const second = await ack(id, admin); // the first acknowledgement stands
    expect(second.json()).toMatchObject({ acknowledgedBy: controllerId });

    // Resolved, then a late sheet of the same batch is quarantined: open again, unacknowledged.
    await clear(s1, 2, batch(), key(80));
    expect(await alertFor(b)).toMatchObject({ status: 'RESOLVED' });
    await quarantine(randomUUID(), 1, b, key(81));
    expect(await alertFor(b)).toMatchObject({
      id,
      status: 'OPEN',
      openSheets: 1,
      resolvedAt: null,
      acknowledgedBy: null,
      acknowledgedAt: null,
    });
  });

  it('is for the controller and board admins only, and refuses bad input and bad events', async () => {
    const hub = signIdentity({ userId: randomUUID(), role: 'HUB', hubId: 'HUB-07' }, SECRET);
    expect((await alerts('', hub)).statusCode).toBe(403);
    expect((await alerts('', admin)).statusCode).toBe(200);
    expect((await alerts('?status=CLOSED')).statusCode).toBe(422);
    expect((await ack(randomUUID())).statusCode).toBe(404);
    expect((await ack('not-a-uuid')).statusCode).toBe(422);
    expect((await ack(randomUUID(), hub)).statusCode).toBe(403);
    await expect(deliver('SheetQuarantined', randomUUID(), 1, { hubId: 'HUB-07' })).rejects.toThrow(
      /bad SheetQuarantined/,
    );
    await expect(
      deliver('SheetQuarantineCleared', 'not-a-sheet', 2, {
        hubId: 'HUB-07',
        batchId: 'B',
        sheetKey: 'K',
      }),
    ).rejects.toThrow(/bad SheetQuarantineCleared/);
  });
});
