import { randomBytes, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  ManualClock,
  closeServer,
  createDatabase,
  createLogger,
  listen,
  runMigrations,
  runPlatformMigrations,
  signIdentity,
} from '@ph/platform';
import {
  EXCHANGES,
  Outbox,
  OutboxRelay,
  connectBroker,
  consume,
  declareQueue,
  deadLetterQueueName,
  outbox,
  retryQueueName,
  type Broker,
  type Handler,
} from '@ph/platform/events';
import { createTestDatabase, type TestDatabase } from '@ph/platform/testing';
import { HubClient, drawSheet, makeBatch, sha256Hex, type Batch } from '@ph/sim-hub';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildScanning } from './app.js';
import { ingestJobs, type ScanningDatabase } from './ingest.js';
import { answerSheet, tables } from './schema.js';
import { S3SheetStore, type SheetStore } from './storage.js';

/**
 * Scenario 16 at sample size: a batch of 30 sheets with two corrupt images, one cut short by the scanner (cannot be
 * decoded) and one damaged in storage (no longer matches its checksum). Real Postgres, RabbitMQ and object store, and
 * the ingest worker taking one job at a time in upload order. Both are quarantined on the first attempt, every sheet
 * after them is accepted, nothing is retried or dead-lettered, and each quarantine is an event naming the hub, batch
 * and sheet (the alert, built from it by the notification service). Rescans clear them.
 */
const AMQP_URL = process.env.TEST_AMQP_URL ?? 'amqp://ph:ph_local_only@localhost:5672';
const S3_ENDPOINT = process.env.S3_ENDPOINT ?? 'http://localhost:8333';
const SECRET = 'internal-secret-for-tests';
const SAMPLE = 30;
const CUT_SHORT = 9;
const DAMAGED = 20;
const logger = createLogger({ service: 'scanning-test', level: 'silent' });

/** Flips a byte of chosen objects on read: what a bad disk or a broken copy would hand back. */
class DamagingStore implements SheetStore {
  readonly damaged = new Set<string>();
  constructor(private readonly inner: SheetStore) {}
  putSheet(key: string, bytes: Buffer) {
    return this.inner.putSheet(key, bytes);
  }
  async readSheet(key: string) {
    const bytes = await this.inner.readSheet(key);
    if (!bytes || !this.damaged.has(key)) return bytes;
    const copy = Buffer.from(bytes);
    const at = copy.length >> 1;
    copy[at] = copy[at]! ^ 0xff;
    return copy;
  }
}

describe('Scenario 16: a corrupt sheet is quarantined and the batch carries on (needs Postgres, RabbitMQ and the object store)', () => {
  const run = `q${randomBytes(3).toString('hex')}`;
  const exam = `EX${randomBytes(3).toString('hex')}`;
  const ingestQueue = { name: `${run}.scan.ingest`, retryDelaysMs: [50, 50, 50] };
  const clock = new ManualClock('2027-02-14T12:00:00Z');
  const out = new Outbox({ producer: 'scanning', clock });
  const store = new DamagingStore(
    new S3SheetStore({
      endpoint: S3_ENDPOINT,
      region: 'us-east-1',
      forcePathStyle: true,
      accessKeyId: process.env.S3_SCANNING_ACCESS_KEY ?? 'ph_scanning_local',
      secretAccessKey: process.env.S3_SCANNING_SECRET_KEY ?? 'ph_scanning_local_secret',
      bucket: 'ph-scanning',
    }),
  );
  const clean = makeBatch({ batchId: `${run}-A`, examId: exam, count: SAMPLE, firstRoll: 1_000 });
  const cut = clean.sheets[CUT_SHORT]!.bytes.subarray(0, 1_500);
  const batch: Batch = {
    ...clean,
    sheets: clean.sheets.map((s, i) =>
      i === CUT_SHORT ? { ...s, bytes: cut, sha256: sha256Hex(cut) } : s,
    ),
  };
  let testDb: TestDatabase;
  let database: ScanningDatabase;
  let server: Server;
  let hub: HubClient;
  let relay: OutboxRelay;
  const brokers: Broker[] = [];
  const handled: { sheetId: string; attempt: number }[] = [];
  let stopWorker: (() => Promise<void>) | undefined;

  const broker = async () => {
    const b = await connectBroker({
      url: AMQP_URL,
      name: `${run}-test`,
      onConnectionLost: () => undefined,
    });
    brokers.push(b);
    return b;
  };
  const events = (type: string) =>
    database.db.select().from(outbox).where(eq(outbox.eventType, type)).orderBy(asc(outbox.seq));
  const states = () =>
    database.db
      .select({
        id: answerSheet.id,
        rollNo: answerSheet.rollNo,
        state: answerSheet.state,
        reason: answerSheet.reason,
        objectKey: answerSheet.objectKey,
        scanNo: answerSheet.scanNo,
      })
      .from(answerSheet)
      .where(eq(answerSheet.examId, exam));
  const waitForIngest = (count: number) =>
    vi.waitFor(
      async () => {
        await relay.publishBatch();
        const rows = await states();
        expect(rows.filter((r) => r.state !== 'RECEIVED')).toHaveLength(count);
      },
      { timeout: 60_000, interval: 200 },
    );

  beforeAll(async () => {
    testDb = await createTestDatabase();
    database = createDatabase({ url: testDb.url, tables, maxConnections: 6 });
    await runPlatformMigrations(database);
    await runMigrations(database, fileURLToPath(new URL('../drizzle', import.meta.url)));
    const { channel } = await broker();
    await declareQueue(channel, ingestQueue, [
      { exchange: EXCHANGES.jobs, routingKeys: [ingestQueue.name] },
    ]);
    const app = buildScanning({
      db: database.db,
      clock,
      logger,
      identitySecret: SECRET,
      outbox: out,
      store,
      ingestQueue: ingestQueue.name,
    });
    server = await listen(app, 0, '127.0.0.1');
    hub = new HubClient(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      signIdentity({ userId: randomUUID(), role: 'HUB', hubId: 'HUB-16' }, SECRET),
    );
    relay = new OutboxRelay({
      database,
      channel: (await broker()).channel,
      producer: 'scanning',
      clock,
    });
  }, 60_000);

  afterAll(async () => {
    await stopWorker?.();
    if (server) await closeServer(server);
    const channel = brokers[0]?.channel;
    if (channel) {
      await channel.deleteQueue(ingestQueue.name).catch(() => undefined);
      await channel.deleteQueue(deadLetterQueueName(ingestQueue.name)).catch(() => undefined);
      for (let n = 1; n <= 3; n++) {
        await channel.deleteQueue(retryQueueName(ingestQueue.name, n)).catch(() => undefined);
      }
    }
    for (const b of brokers) await b.close().catch(() => undefined);
    await database?.close();
    await testDb?.drop();
  });

  it('quarantines both corrupt sheets on the first attempt and accepts every other sheet, before and after them', async () => {
    const uploaded = await hub.upload(batch);
    expect(uploaded.statuses).toEqual({ 201: SAMPLE });
    // The sheet damaged after it was stored: the upload checked its checksum, the read-back no longer matches.
    const rows = await states();
    const damaged = rows.find((r) => r.rollNo === clean.sheets[DAMAGED]!.rollNo)!;
    store.damaged.add(damaged.objectKey);

    // One worker, one job at a time, in upload order: a stuck or retried sheet would hold up every one behind it.
    const inner = ingestJobs({ clock, logger, outbox: out, store });
    const handler: Handler = async (envelope, ctx) => {
      handled.push({
        sheetId: (envelope.payload as { sheetId: string }).sheetId,
        attempt: ctx.attempt,
      });
      await inner(envelope, ctx);
    };
    const worker = await consume({
      channel: (await broker()).channel,
      queue: ingestQueue,
      database,
      clock,
      logger,
      prefetch: 1,
      handler,
    });
    stopWorker = () => worker.stop(1_000).catch(() => undefined);
    await waitForIngest(SAMPLE);

    const after = await states();
    const byRoll = new Map(after.map((r) => [r.rollNo, r]));
    const quarantined = after.filter((r) => r.state === 'QUARANTINED');
    expect(quarantined.map((r) => r.rollNo).sort()).toEqual(
      [batch.sheets[CUT_SHORT]!.rollNo, batch.sheets[DAMAGED]!.rollNo].sort(),
    );
    expect(byRoll.get(batch.sheets[CUT_SHORT]!.rollNo)!.reason).toMatch(/^UNDECODABLE/);
    expect(byRoll.get(batch.sheets[DAMAGED]!.rollNo)!.reason).toBe('CHECKSUM_MISMATCH');
    expect(after.filter((r) => r.state === 'ACCEPTED')).toHaveLength(SAMPLE - 2);

    // Each sheet was handled once, on the first attempt, and the sheets after each corrupt one came after it.
    expect(handled).toHaveLength(SAMPLE);
    expect(handled.every((h) => h.attempt === 1)).toBe(true);
    const order = handled.map((h) => h.sheetId);
    const position = (roll: string) => order.indexOf(byRoll.get(roll)!.id);
    const later = batch.sheets.slice(CUT_SHORT + 1).map((s) => s.rollNo);
    expect(later.every((roll) => position(roll) > position(batch.sheets[CUT_SHORT]!.rollNo))).toBe(
      true,
    );
    expect(later.filter((roll) => byRoll.get(roll)!.state === 'ACCEPTED')).toHaveLength(
      later.length - 1,
    );
    const { channel } = brokers[0]!;
    expect((await channel.checkQueue(deadLetterQueueName(ingestQueue.name))).messageCount).toBe(0);
    for (let n = 1; n <= 3; n++) {
      expect((await channel.checkQueue(retryQueueName(ingestQueue.name, n))).messageCount).toBe(0);
    }

    // The alert's source: one event per quarantined sheet, naming the hub, batch and sheet, and why.
    // In the order the worker met them: the cut-short sheet first.
    const alerts = await events('SheetQuarantined');
    expect(alerts.map((e) => e.payload)).toEqual([
      {
        hubId: 'HUB-16',
        batchId: batch.batchId,
        sheetKey: batch.sheets[CUT_SHORT]!.sheetKey,
        reason: byRoll.get(batch.sheets[CUT_SHORT]!.rollNo)!.reason,
        objectKey: byRoll.get(batch.sheets[CUT_SHORT]!.rollNo)!.objectKey,
      },
      {
        hubId: 'HUB-16',
        batchId: batch.batchId,
        sheetKey: batch.sheets[DAMAGED]!.sheetKey,
        reason: 'CHECKSUM_MISMATCH',
        objectKey: damaged.objectKey,
      },
    ]);
    expect(alerts.map((e) => e.aggregateVersion)).toEqual([1, 1]);
    expect(await events('SheetAccepted')).toHaveLength(SAMPLE - 2);
    expect(await events('SheetQuarantineCleared')).toHaveLength(0);

    expect((await hub.session(uploaded.session.sessionId)).body).toMatchObject({
      complete: false,
      acceptedCount: SAMPLE - 2,
      quarantinedCount: 2,
    });
  }, 90_000);

  it('clears each quarantine once its rescan is accepted, and the batch is complete', async () => {
    const rescan: Batch = {
      batchId: `${run}-R`,
      examId: exam,
      shiftId: 'S1',
      sheets: [CUT_SHORT, DAMAGED].map((i) => {
        const s = clean.sheets[i]!;
        const bytes = drawSheet({
          examId: exam,
          shiftId: 'S1',
          rollNo: s.rollNo,
          serial: s.serial,
          responses: s.responses,
          scan: 2,
        });
        return { ...s, bytes, sha256: sha256Hex(bytes) };
      }),
    };
    expect((await hub.upload(rescan)).statuses).toEqual({ 201: 2 });
    await vi.waitFor(
      async () => {
        await relay.publishBatch();
        expect((await states()).every((r) => r.state === 'ACCEPTED')).toBe(true);
      },
      { timeout: 60_000, interval: 200 },
    );
    const cleared = await events('SheetQuarantineCleared');
    expect(cleared.map((e) => [e.aggregateVersion, e.payload])).toEqual(
      expect.arrayContaining(
        rescan.sheets.map((s) => [
          2,
          { hubId: 'HUB-16', batchId: rescan.batchId, sheetKey: s.sheetKey },
        ]),
      ),
    );
    expect(cleared).toHaveLength(2);
    const original = (await hub.open(batch)).body;
    expect((await hub.session(original.sessionId)).body).toMatchObject({
      complete: true,
      acceptedCount: SAMPLE,
      quarantinedCount: 0,
    });
  }, 90_000);
});
