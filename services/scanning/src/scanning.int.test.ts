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
} from '@ph/platform/events';
import { createTestDatabase, type TestDatabase } from '@ph/platform/testing';
import { HubClient, UploadCut, drawSheet, makeBatch, sha256Hex, type Batch } from '@ph/sim-hub';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildScanning } from './app.js';
import { ingestJobs, ingestSheet, type IngestDeps, type ScanningDatabase } from './ingest.js';
import {
  answerSheet,
  manifestEntry,
  sheetConflict,
  sheetResponse,
  sheetScanHistory,
  tables,
} from './schema.js';
import { S3SheetStore, type SheetStore } from './storage.js';

/**
 * Scenario 7 at sample size: a batch of 40 sheets, real Postgres, RabbitMQ and object store. The upload breaks and
 * resumes, the batch is sent twice, and the ingest worker is killed halfway. Sheets = manifest, no duplicate sheet,
 * no second ingest job, one SheetAccepted per sheet.
 */
const AMQP_URL = process.env.TEST_AMQP_URL ?? 'amqp://ph:ph_local_only@localhost:5672';
const S3_ENDPOINT = process.env.S3_ENDPOINT ?? 'http://localhost:8333';
const SECRET = 'internal-secret-for-tests';
const SAMPLE = 40;
const logger = createLogger({ service: 'scanning-test', level: 'silent' });

/** Counts writes per key on top of the real store. */
class CountingStore implements SheetStore {
  readonly writes = new Map<string, number>();
  constructor(private readonly inner: SheetStore) {}
  async putSheet(key: string, bytes: Buffer) {
    await this.inner.putSheet(key, bytes);
    this.writes.set(key, (this.writes.get(key) ?? 0) + 1);
  }
  readSheet(key: string) {
    return this.inner.readSheet(key);
  }
}

describe('Scenario 7: resumable answer-sheet upload (needs Postgres, RabbitMQ and the object store)', () => {
  const run = `t${randomBytes(3).toString('hex')}`;
  const exam = `EX${randomBytes(3).toString('hex')}`;
  const ingestQueue = { name: `${run}.scan.ingest`, retryDelaysMs: [50, 50, 50] };
  const clock = new ManualClock('2027-02-14T12:00:00Z');
  const out = new Outbox({ producer: 'scanning', clock });
  const store = new CountingStore(
    new S3SheetStore({
      endpoint: S3_ENDPOINT,
      region: 'us-east-1',
      forcePathStyle: true,
      accessKeyId: process.env.S3_SCANNING_ACCESS_KEY ?? 'ph_scanning_local',
      secretAccessKey: process.env.S3_SCANNING_SECRET_KEY ?? 'ph_scanning_local_secret',
      bucket: 'ph-scanning',
    }),
  );
  const batchA = makeBatch({
    batchId: `${run}-A`,
    examId: exam,
    count: SAMPLE,
    unreadable: [3, 17],
  });
  let testDb: TestDatabase;
  let database: ScanningDatabase;
  let server: Server;
  let hub: HubClient;
  let otherHub: HubClient;
  const brokers: Broker[] = [];

  const broker = async () => {
    const b = await connectBroker({
      url: AMQP_URL,
      name: `${run}-test`,
      onConnectionLost: () => undefined,
    });
    brokers.push(b);
    return b;
  };
  const count = async (query: string, params: unknown[] = []) =>
    Number((await database.pool.query<{ n: string }>(query, params)).rows[0]!.n);
  const sheets = () => count('SELECT count(*) AS n FROM answer_sheet WHERE exam_id = $1', [exam]);
  const jobs = () => count("SELECT count(*) AS n FROM outbox WHERE event_type = 'IngestSheet'");
  const events = (type: string) =>
    database.db.select().from(outbox).where(eq(outbox.eventType, type));
  const deps = (extra: Partial<IngestDeps> = {}): IngestDeps => ({
    clock,
    logger,
    outbox: out,
    store,
    ...extra,
  });
  const identity = (hubId: string) =>
    signIdentity({ userId: randomUUID(), role: 'HUB', hubId }, SECRET);

  beforeAll(async () => {
    testDb = await createTestDatabase();
    database = createDatabase({ url: testDb.url, tables, maxConnections: 12 });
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
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    hub = new HubClient(base, identity('HUB-01'));
    otherHub = new HubClient(base, identity('HUB-02'));
  }, 60_000);

  afterAll(async () => {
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

  it('resumes a broken upload: only the missing sheets are sent, one sheet and one job each', async () => {
    const started = performance.now();
    await expect(hub.upload(batchA, { cutAfter: 15 })).rejects.toThrow(UploadCut);
    const opened = await hub.open(batchA);
    expect(opened.status).toBe(200); // the same session again
    expect(opened.body.missing).toHaveLength(SAMPLE - 15);
    expect(opened.body.counts).toEqual({ RECEIVED: 15, EXPECTED: SAMPLE - 15 });
    // Not complete yet: the commit is refused and says what is missing.
    const early = await hub.commit(opened.body.sessionId);
    expect(early.status).toBe(409);
    expect(early.body.missing).toHaveLength(SAMPLE - 15);

    const resumed = await hub.upload(batchA);
    expect(resumed.statuses).toEqual({ 201: SAMPLE - 15 });
    expect(resumed.session).toMatchObject({
      sessionId: opened.body.sessionId,
      status: 'COMMITTED',
      manifestCount: SAMPLE,
      missing: [],
    });
    const elapsed = performance.now() - started;
    expect(await sheets()).toBe(SAMPLE);
    expect(await jobs()).toBe(SAMPLE);
    expect(await events('BatchCommitted')).toHaveLength(1);
    process.stdout.write(
      `${JSON.stringify({ upload: SAMPLE, seconds: Math.round(elapsed) / 1000, sheetsPerSecond: Math.round((SAMPLE / elapsed) * 10_000) / 10 })}
`,
    );
  });

  it('creates nothing when the batch is uploaded twice, under the same or a new batch id', async () => {
    // Same batch id: the committed session has nothing missing.
    const again = await hub.upload(batchA);
    expect(again.statuses).toEqual({});
    // Every sheet sent again anyway (a hub that ignores `missing`): no-ops.
    const { sessionId } = (await hub.open(batchA)).body;
    for (const s of batchA.sheets.slice(0, 5)) {
      expect((await hub.putSheet(sessionId, s.sheetKey, s.bytes, s.sha256)).status).toBe(200);
    }
    // A new batch id with the same sheets: each is a DUPLICATE of the sheet already in.
    const copy: Batch = { ...batchA, batchId: `${run}-A-copy` };
    const duplicate = await hub.upload(copy);
    expect(duplicate.statuses).toEqual({ 200: SAMPLE });
    expect(duplicate.session.counts).toEqual({ DUPLICATE: SAMPLE });
    expect(await sheets()).toBe(SAMPLE);
    expect(await jobs()).toBe(SAMPLE);
    expect(await events('BatchCommitted')).toHaveLength(2);
  });

  it('never overwrites a sheet: another image for the same sheet key is a conflict for review', async () => {
    const original = batchA.sheets[0]!;
    const rescan = drawSheet({
      examId: exam,
      shiftId: 'S1',
      rollNo: original.rollNo,
      serial: original.serial,
      responses: original.responses,
      scan: 2,
    });
    const batchC: Batch = {
      batchId: `${run}-C`,
      examId: exam,
      shiftId: 'S1',
      sheets: [{ ...original, bytes: rescan, sha256: sha256Hex(rescan) }],
    };
    const { sessionId } = (await hub.open(batchC)).body;
    for (let i = 0; i < 2; i++) {
      const put = await hub.putSheet(sessionId, original.sheetKey, rescan, sha256Hex(rescan));
      expect(put.status).toBe(409);
      expect(put.body).toMatchObject({ status: 'CONFLICT' });
    }
    const [sheet] = await database.db
      .select()
      .from(answerSheet)
      .where(and(eq(answerSheet.examId, exam), eq(answerSheet.rollNo, original.rollNo)));
    expect(sheet!.sha256.toString('hex')).toBe(original.sha256);
    const conflicts = await database.db.select().from(sheetConflict);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]!.otherSha256.toString('hex')).toBe(sha256Hex(rescan));
    expect(conflicts[0]!.otherObjectKey).not.toBe(sheet!.objectKey);
    expect(await events('SheetFlagged')).toHaveLength(1);
    expect(await sheets()).toBe(SAMPLE);
    // Every entry has an answer, so the batch can be committed, but it is not complete: the conflict needs review.
    expect((await hub.commit(sessionId)).status).toBe(200);
    expect((await hub.session(sessionId)).body).toMatchObject({
      status: 'COMMITTED',
      complete: false,
      conflictCount: 1,
      problems: [{ sheetKey: original.sheetKey, problem: 'CONFLICT' }],
    });
  });

  it('refuses a wrong checksum, a sheet outside the manifest, a changed manifest and another hub', async () => {
    const batchD = makeBatch({ batchId: `${run}-D`, examId: exam, count: 2, firstRoll: 900 });
    const { sessionId } = (await hub.open(batchD)).body;
    const [s1, s2] = batchD.sheets;
    expect((await hub.putSheet(sessionId, s1!.sheetKey, s2!.bytes, s1!.sha256)).status).toBe(422);
    expect((await hub.putSheet(sessionId, s1!.sheetKey, s1!.bytes, s2!.sha256)).status).toBe(422);
    expect((await hub.putSheet(sessionId, `${exam}:S1:R999:1`, s1!.bytes, s1!.sha256)).status).toBe(
      422,
    );
    const changed = { ...batchD, sheets: [s1!] };
    expect((await hub.open(changed)).status).toBe(409);
    expect((await otherHub.session(sessionId)).status).toBe(404);
    expect((await otherHub.putSheet(sessionId, s1!.sheetKey, s1!.bytes, s1!.sha256)).status).toBe(
      404,
    );
    // Nothing was recorded by any of these.
    expect((await hub.session(sessionId)).body.counts).toEqual({ EXPECTED: 2 });
  });

  it('ingests every sheet once although the worker is killed halfway, and stores the answers per question', async () => {
    const relay = new OutboxRelay({
      database,
      channel: (await broker()).channel,
      producer: 'scanning',
      clock,
    });
    const started = performance.now();
    const heapBefore = process.memoryUsage().heapUsed;
    let peakRss = 0;
    const sampleMemory = () => {
      peakRss = Math.max(peakRss, process.memoryUsage().rss);
    };
    const accepted = () =>
      count("SELECT count(*) AS n FROM answer_sheet WHERE exam_id = $1 AND state <> 'RECEIVED'", [
        exam,
      ]);

    // Worker 1 dies while holding its 15th sheet: decoded, nothing committed, the job not acknowledged.
    const doomed = await broker();
    let decoded = 0;
    let killed: Promise<void> | undefined;
    const first = await consume({
      channel: doomed.channel,
      queue: ingestQueue,
      database,
      clock,
      logger,
      prefetch: 8,
      handler: ingestJobs(
        deps({
          onDecoded: () => {
            sampleMemory();
            if (++decoded < 15) return;
            killed ??= doomed.connection.close().catch(() => undefined);
            throw new Error('worker killed');
          },
        }),
      ),
    });
    await relay.publishBatch();
    await vi.waitFor(() => expect(killed).toBeDefined(), { timeout: 30_000 });
    await killed;
    await first.stop(1_000).catch(() => undefined);
    const halfway = await accepted();
    expect(halfway).toBeGreaterThan(0);
    expect(halfway).toBeLessThan(SAMPLE);

    const second = await consume({
      channel: (await broker()).channel,
      queue: ingestQueue,
      database,
      clock,
      logger,
      prefetch: 8,
      handler: ingestJobs(deps({ onDecoded: sampleMemory })),
    });
    await vi.waitFor(async () => expect(await accepted()).toBe(SAMPLE), {
      timeout: 60_000,
      interval: 200,
    });
    const elapsed = performance.now() - started;
    await second.stop(1_000);

    // Every sheet ACCEPTED once: 150 responses each, one SheetAccepted each.
    expect(
      await count(
        "SELECT count(*) AS n FROM answer_sheet WHERE exam_id = $1 AND state = 'ACCEPTED'",
        [exam],
      ),
    ).toBe(SAMPLE);
    expect(await count('SELECT count(*) AS n FROM sheet_response')).toBe(SAMPLE * 150);
    const acceptedEvents = await events('SheetAccepted');
    expect(acceptedEvents).toHaveLength(SAMPLE);
    expect(new Set(acceptedEvents.map((e) => e.aggregateId)).size).toBe(SAMPLE);
    // The stored answers are the ones the candidate marked; the two sheets without recognition data are kept,
    // flagged not machine-readable.
    const known = batchA.sheets[5]!;
    const [sheet] = await database.db
      .select()
      .from(answerSheet)
      .where(and(eq(answerSheet.examId, exam), eq(answerSheet.rollNo, known.rollNo)));
    const stored = await database.db
      .select()
      .from(sheetResponse)
      .where(eq(sheetResponse.sheetId, sheet!.id))
      .orderBy(sheetResponse.qNo);
    expect(stored.map((r) => r.marked)).toEqual(known.responses);
    expect(
      await count(
        'SELECT count(*) AS n FROM answer_sheet WHERE exam_id = $1 AND readable = false AND reason = $2',
        [exam, 'NO_OMR_DATA'],
      ),
    ).toBe(2);
    // Batch A's entries all ACCEPTED; each image written once per upload of a new sheet (none rewritten).
    const entries = await database.db
      .select()
      .from(manifestEntry)
      .where(eq(manifestEntry.status, 'ACCEPTED'));
    expect(entries).toHaveLength(SAMPLE);
    expect([...store.writes.values()].every((n) => n === 1)).toBe(true);
    await relay.publishBatch(); // SheetAccepted has no consumer here yet; just empty the outbox

    const bytes = batchA.sheets.reduce((n, s) => n + s.bytes.length, 0);
    process.stdout.write(
      `${JSON.stringify({
        sample: SAMPLE,
        seconds: Math.round(elapsed) / 1000,
        sheetsPerSecond: Math.round((SAMPLE / elapsed) * 10_000) / 10,
        sheetKiB: Math.round(bytes / SAMPLE / 102.4) / 10,
        heapGrowthMiB: Math.round((process.memoryUsage().heapUsed - heapBefore) / 2 ** 20),
        peakRssMiB: Math.round(peakRss / 2 ** 20),
      })}\n`,
    );
  }, 90_000);

  it('skips a duplicate job for a sheet already ingested: no second set of answers or event', async () => {
    const [sheet] = await database.db
      .select()
      .from(answerSheet)
      .where(eq(answerSheet.examId, exam));
    const before = (await events('SheetAccepted')).length;
    await database.db.transaction((tx) => ingestSheet(deps(), sheet!.id, tx));
    expect((await events('SheetAccepted')).length).toBe(before);
  });

  it('quarantines a corrupt image and carries on with the rest of the batch', async () => {
    const batchE = makeBatch({ batchId: `${run}-E`, examId: exam, count: 2, firstRoll: 500 });
    const good = batchE.sheets[0]!;
    const broken = batchE.sheets[1]!.bytes.subarray(0, 2_000); // cut off mid-upload by the scanner
    const corrupt: Batch = {
      ...batchE,
      sheets: [good, { ...batchE.sheets[1]!, bytes: broken, sha256: sha256Hex(broken) }],
    };
    const uploaded = await hub.upload(corrupt);
    expect(uploaded.statuses).toEqual({ 201: 2 });
    const ids = await database.db
      .select({ id: answerSheet.id, rollNo: answerSheet.rollNo })
      .from(answerSheet)
      .where(eq(answerSheet.batchId, batchE.batchId));
    for (const { id } of ids) await database.db.transaction((tx) => ingestSheet(deps(), id, tx));
    const states = await database.db
      .select({ rollNo: answerSheet.rollNo, state: answerSheet.state, reason: answerSheet.reason })
      .from(answerSheet)
      .where(eq(answerSheet.batchId, batchE.batchId));
    expect(states.find((s) => s.rollNo === good.rollNo)).toMatchObject({ state: 'ACCEPTED' });
    expect(states.find((s) => s.rollNo !== good.rollNo)).toMatchObject({
      state: 'QUARANTINED',
      reason: expect.stringMatching(/^UNDECODABLE/) as unknown,
    });
    const quarantined = await events('SheetQuarantined');
    expect(quarantined).toHaveLength(1);
    expect(quarantined[0]!.payload).toMatchObject({ hubId: 'HUB-01', batchId: batchE.batchId });
    expect((await hub.commit(uploaded.session.sessionId)).status).toBe(200);
    expect((await hub.session(uploaded.session.sessionId)).body).toMatchObject({
      status: 'COMMITTED',
      acceptedCount: 1,
      quarantinedCount: 1,
      complete: false,
      problems: [{ sheetKey: batchE.sheets[1]!.sheetKey, problem: 'QUARANTINED' }],
    });
    corruptSession = uploaded.session.sessionId;
    corruptSheet = batchE.sheets[1]!;
  });

  let corruptSession = '';
  let corruptSheet: Batch['sheets'][number] | undefined;

  it('replaces a quarantined scan with a rescan: kept in the history, ingested once more, batch complete', async () => {
    const original = corruptSheet!;
    const rescan: Batch = {
      batchId: `${run}-F`,
      examId: exam,
      shiftId: 'S1',
      sheets: [original],
    };
    const [before] = await database.db
      .select()
      .from(answerSheet)
      .where(and(eq(answerSheet.examId, exam), eq(answerSheet.rollNo, original.rollNo)));
    const uploaded = await hub.upload(rescan);
    expect(uploaded.statuses).toEqual({ 201: 1 });
    // A resend of the same rescan is not another scan.
    const again = await hub.putSheet(
      uploaded.session.sessionId,
      original.sheetKey,
      original.bytes,
      original.sha256,
    );
    expect(again.status).toBe(200);

    const [replaced] = await database.db
      .select()
      .from(answerSheet)
      .where(eq(answerSheet.id, before!.id));
    expect(replaced).toMatchObject({ state: 'RECEIVED', scanNo: 2, batchId: rescan.batchId });
    expect(replaced!.sha256.toString('hex')).toBe(original.sha256);
    const history = await database.db
      .select()
      .from(sheetScanHistory)
      .where(eq(sheetScanHistory.sheetId, before!.id));
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      scanNo: 1,
      state: 'QUARANTINED',
      objectKey: before!.objectKey,
      batchId: `${run}-E`,
    });
    expect(history[0]!.sha256.equals(before!.sha256)).toBe(true);
    const sheetJobs = await database.db
      .select()
      .from(outbox)
      .where(and(eq(outbox.eventType, 'IngestSheet'), eq(outbox.aggregateId, before!.id)));
    expect(sheetJobs.map((j) => j.aggregateVersion).sort()).toEqual([1, 2]);

    // Both jobs reach the worker (the first one late): the sheet is read once, from the rescan.
    await database.db.transaction((tx) => ingestSheet(deps(), before!.id, tx));
    await database.db.transaction((tx) => ingestSheet(deps(), before!.id, tx));
    const accepted = (await events('SheetAccepted')).filter((e) => e.aggregateId === before!.id);
    expect(accepted).toHaveLength(1);
    expect(accepted[0]!.aggregateVersion).toBe(2);
    expect(
      await count('SELECT count(*) AS n FROM sheet_response WHERE sheet_id = $1', [before!.id]),
    ).toBe(150);

    expect((await hub.commit(uploaded.session.sessionId)).status).toBe(200);
    expect((await hub.session(uploaded.session.sessionId)).body).toMatchObject({
      complete: true,
      acceptedCount: 1,
      problems: [],
    });
    // The batch whose scan was quarantined is complete too, now that its sheet is accepted.
    expect((await hub.session(corruptSession)).body).toMatchObject({
      complete: true,
      acceptedCount: 2,
      quarantinedCount: 0,
      problems: [],
    });
    // An accepted sheet is never replaced: another scan of it now is a conflict.
    const third = drawSheet({
      examId: exam,
      shiftId: 'S1',
      rollNo: original.rollNo,
      serial: original.serial,
      responses: original.responses,
      scan: 3,
    });
    const late = makeBatch({ batchId: `${run}-G`, examId: exam, count: 0 });
    const { sessionId } = (
      await hub.open({ ...late, sheets: [{ ...original, bytes: third, sha256: sha256Hex(third) }] })
    ).body;
    expect((await hub.putSheet(sessionId, original.sheetKey, third, sha256Hex(third))).status).toBe(
      409,
    );
  });

  it('keeps one sheet when two hubs send different images for a new sheet at the same moment', async () => {
    const [sheet] = makeBatch({
      batchId: `${run}-H`,
      examId: exam,
      count: 1,
      firstRoll: 700,
    }).sheets;
    const other = drawSheet({
      examId: exam,
      shiftId: 'S1',
      rollNo: sheet!.rollNo,
      serial: sheet!.serial,
      responses: sheet!.responses,
      scan: 2,
    });
    const one: Batch = { batchId: `${run}-H1`, examId: exam, shiftId: 'S1', sheets: [sheet!] };
    const two: Batch = {
      ...one,
      batchId: `${run}-H2`,
      sheets: [{ ...sheet!, bytes: other, sha256: sha256Hex(other) }],
    };
    const [s1, s2] = await Promise.all([hub.open(one), otherHub.open(two)]);
    const puts = await Promise.all([
      hub.putSheet(s1.body.sessionId, sheet!.sheetKey, sheet!.bytes, sheet!.sha256),
      otherHub.putSheet(s2.body.sessionId, sheet!.sheetKey, other, sha256Hex(other)),
    ]);
    expect(puts.map((p) => p.status).sort()).toEqual([201, 409]);
    const rows = await database.db
      .select()
      .from(answerSheet)
      .where(and(eq(answerSheet.examId, exam), eq(answerSheet.rollNo, sheet!.rollNo)));
    expect(rows).toHaveLength(1);
    expect(
      await count(
        "SELECT count(*) AS n FROM outbox WHERE event_type = 'IngestSheet' AND aggregate_id = $1",
        [rows[0]!.id],
      ),
    ).toBe(1);
    expect(
      await count('SELECT count(*) AS n FROM sheet_conflict WHERE sheet_id = $1', [rows[0]!.id]),
    ).toBe(1);
  });
});
