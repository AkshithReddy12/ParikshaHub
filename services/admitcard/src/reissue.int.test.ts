import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import {
  ManualClock,
  createDatabase,
  createLogger,
  runMigrations,
  runPlatformMigrations,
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
  type Envelope,
} from '@ph/platform/events';
import { createTestDatabase, type TestDatabase } from '@ph/platform/testing';
import { and, asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  cardJobs,
  reconcileCards,
  releaseCards,
  type AdmitCardDatabase,
  type WorkerDeps,
} from './cards.js';
import { samplePng } from './png.js';
import { project } from './projections.js';
import { cardObjectKey, qrToken, qrTokenHash } from './render.js';
import { admitCard, cardJob, tables } from './schema.js';
import { S3CardStore, type CardStore } from './storage.js';

/**
 * Scenario 5 at sample size (30 seated candidates; never the full 9 lakh): a photo changes after the bulk release
 * started. Only that candidate's card is superseded and redrawn, on the priority queue, while bulk cards still wait.
 * Real Postgres, RabbitMQ and object store.
 */
const AMQP_URL = process.env.TEST_AMQP_URL ?? 'amqp://ph:ph_local_only@localhost:5672';
const S3_ENDPOINT = process.env.S3_ENDPOINT ?? 'http://localhost:8333';
const QR_SECRET = 'qr-secret-for-tests-only';
const EXAM = `EXAM-${randomBytes(3).toString('hex')}`;
const SAMPLE = 30;
/** How long a bulk card takes to store here: stands in for a long bulk backlog at full size. */
const BULK_DELAY_MS = 150;
const logger = createLogger({ service: 'reissue-test', level: 'silent' });

class CountingStore implements CardStore {
  readonly writes = new Map<string, number>();
  constructor(private readonly inner: CardStore) {}
  readUpload(key: string) {
    return this.inner.readUpload(key);
  }
  readCard(key: string) {
    return this.inner.readCard(key);
  }
  async putCard(key: string, bytes: Buffer) {
    await this.inner.putCard(key, bytes);
    this.writes.set(key, (this.writes.get(key) ?? 0) + 1);
  }
  presignCard(key: string, ttl: number, filename: string) {
    return this.inner.presignCard(key, ttl, filename);
  }
}

describe('Scenario 5: photo change after the admit card (needs the Postgres, RabbitMQ and object store containers)', () => {
  const run = `t${randomBytes(3).toString('hex')}`;
  const queues = {
    bulk: { name: `${run}.cards.bulk`, retryDelaysMs: [50, 50, 50] },
    priority: { name: `${run}.cards.priority`, retryDelaysMs: [50, 50, 50] },
  };
  const clock = new ManualClock('2027-01-28T10:00:00Z');
  const out = new Outbox({ producer: 'admitcard', clock });
  const store = new CountingStore(
    new S3CardStore({
      endpoint: S3_ENDPOINT,
      publicEndpoint: S3_ENDPOINT,
      region: 'us-east-1',
      forcePathStyle: true,
      accessKeyId: process.env.S3_ADMITCARD_ACCESS_KEY ?? 'ph_admitcard_local',
      secretAccessKey: process.env.S3_ADMITCARD_SECRET_KEY ?? 'ph_admitcard_local_secret',
      cardsBucket: 'ph-cards',
      uploadsBucket: 'ph-application',
    }),
  );
  const uploads = new S3Client({
    endpoint: S3_ENDPOINT,
    region: 'us-east-1',
    forcePathStyle: true,
    credentials: {
      accessKeyId: process.env.S3_ACCESS_KEY ?? 'ph_application_local',
      secretAccessKey: process.env.S3_SECRET_KEY ?? 'ph_application_local_secret',
    },
  });
  let testDb: TestDatabase;
  let database: AdmitCardDatabase;
  let relay: OutboxRelay;
  const brokers: Broker[] = [];
  const candidates: string[] = [];

  const broker = async () => {
    const b = await connectBroker({
      url: AMQP_URL,
      name: `${run}-test`,
      onConnectionLost: () => undefined,
    });
    brokers.push(b);
    return b;
  };
  const handle = project({
    clock,
    outbox: out,
    qrSecret: QR_SECRET,
    priorityQueue: queues.priority.name,
  });
  const deliver = (type: string, payload: object, version = 1) =>
    database.db.transaction((tx) =>
      handle({ type, payload, aggregate: { type: 'X', id: randomUUID(), version } } as Envelope, {
        tx,
        attempt: 1,
        gap: false,
      }),
    );
  const worker = (extra: Partial<WorkerDeps> = {}): WorkerDeps => ({
    database,
    clock,
    logger,
    outbox: out,
    store,
    qrSecret: QR_SECRET,
    ...extra,
  });
  const releaseDeps = () => ({
    database,
    clock,
    outbox: out,
    qrSecret: QR_SECRET,
    bulkQueue: queues.bulk.name,
    priorityQueue: queues.priority.name,
  });
  const release = () => releaseCards(releaseDeps(), EXAM, 'controller');
  const count = async (query: string, params: unknown[] = []) =>
    Number((await database.pool.query<{ n: string }>(query, params)).rows[0]!.n);
  const cardsOf = (candidateId: string) =>
    database.db
      .select()
      .from(admitCard)
      .where(eq(admitCard.candidateId, candidateId))
      .orderBy(asc(admitCard.version));
  const jobOf = async (candidateId: string, version: number) =>
    (
      await database.db
        .select()
        .from(cardJob)
        .where(and(eq(cardJob.candidateId, candidateId), eq(cardJob.cardVersion, version)))
    )[0];
  const eventsOf = async (type: string, candidateId: string) =>
    (
      await database.db
        .select()
        .from(outbox)
        .where(and(eq(outbox.eventType, type), eq(outbox.aggregateId, candidateId)))
        .orderBy(asc(outbox.aggregateVersion))
    ).map((e) => e.payload as Record<string, unknown>);

  const putImage = (key: string, body: Buffer) =>
    uploads.send(
      new PutObjectCommand({
        Bucket: 'ph-application',
        Key: key,
        Body: body,
        ContentType: 'image/png',
      }),
    );
  const newPhoto = async (candidateId: string, version: number) => {
    const key = `photos/${candidateId}/${version}.png`;
    await putImage(key, samplePng(240, 300, 5000 + version));
    await deliver('CandidatePhotoChanged', {
      applicationId: randomUUID(),
      candidateId,
      examId: EXAM,
      photoKey: key,
      photoVersion: version,
    });
  };
  const seat = (candidateId: string, allocationVersion: number, centreShiftId: string | null) =>
    deliver('AllocationChanged', {
      candidateId,
      examId: EXAM,
      allocationVersion,
      runId: randomUUID(),
      centreShiftId,
      seatKind: centreShiftId ? 'GENERAL' : null,
      active: centreShiftId !== null,
      reason: 'BASE_RUN',
    });
  const venue = (c: string) =>
    deliver('CentreShiftConfigured', {
      centreShiftId: `${c}:S1`,
      examId: EXAM,
      centreCode: c,
      districtCode: 'D02',
      shiftId: 'S1',
      generalSeats: 400,
      groundFloorSeats: 30,
      scribeSlots: 10,
      status: 'ACTIVE',
      venue: {
        name: `Government School ${c}`,
        address: `${c} School Road, District 2`,
        startsAt: '2027-02-14T04:00:00.000Z',
        reportingAt: '2027-02-14T02:30:00.000Z',
        gateClosesAt: '2027-02-14T03:30:00.000Z',
      },
      version: 1,
    });

  /** A candidate as application and allocation describe them, seated, with a photo and signature uploaded. */
  async function addCandidate(i: number): Promise<string> {
    const candidateId = randomUUID();
    await putImage(`photos/${candidateId}/1.png`, samplePng(240, 300, i));
    await putImage(`signatures/${candidateId}/1.png`, samplePng(240, 80, i + 1000));
    await deliver('ApplicationSubmitted', {
      applicationId: randomUUID(),
      candidateId,
      examId: EXAM,
      rollNo: `R5${String(i).padStart(8, '0')}`,
      submittedAt: '2026-12-10T10:00:00.000Z',
      fullName: `Candidate ${i} Rao`,
      dob: '2001-04-09',
      gender: 'FEMALE',
      guardianName: 'Ravi Rao',
      photoIdType: 'AADHAAR',
      photoIdLast4: '4321',
      needsGroundFloor: false,
      needsScribe: false,
      photoKey: `photos/${candidateId}/1.png`,
      photoVersion: 1,
      signatureKey: `signatures/${candidateId}/1.png`,
    });
    await seat(candidateId, 1, `C02${i % 3}:S1`);
    return candidateId;
  }

  beforeAll(async () => {
    testDb = await createTestDatabase();
    database = createDatabase({ url: testDb.url, tables, maxConnections: 10 });
    await runPlatformMigrations(database);
    await runMigrations(database, fileURLToPath(new URL('../drizzle', import.meta.url)));
    for (let c = 0; c < 3; c++) await venue(`C02${c}`);
    for (let i = 1; i <= SAMPLE; i++) candidates.push(await addCandidate(i));
    // The bulk release order is by candidate id.
    candidates.sort();
    const { channel } = await broker();
    for (const q of Object.values(queues)) {
      await declareQueue(channel, q, [{ exchange: EXCHANGES.jobs, routingKeys: [q.name] }]);
    }
    relay = new OutboxRelay({
      database,
      channel: (await broker()).channel,
      producer: 'admitcard',
      clock,
    });
  }, 60_000);

  afterAll(async () => {
    const channel = brokers[0]?.channel;
    if (channel) {
      for (const q of Object.values(queues)) {
        await channel.deleteQueue(q.name).catch(() => undefined);
        await channel.deleteQueue(deadLetterQueueName(q.name)).catch(() => undefined);
        for (let n = 1; n <= 3; n++) {
          await channel.deleteQueue(retryQueueName(q.name, n)).catch(() => undefined);
        }
      }
    }
    for (const b of brokers) await b.close().catch(() => undefined);
    await database?.close();
    await testDb?.drop();
  });

  it('redraws only the changed cards, on the priority queue, while bulk cards still wait', async () => {
    expect(await release()).toBe(SAMPLE);
    // The card worker as startWorker runs it: a priority consumer on its own channel, and the bulk consumer.
    const bulk = await consume({
      channel: (await broker()).channel,
      queue: queues.bulk,
      database,
      clock,
      logger,
      prefetch: 2,
      handler: cardJobs(
        worker({ onStored: () => new Promise((r) => setTimeout(r, BULK_DELAY_MS)) }),
      ),
    });
    const priority = await consume({
      channel: (await broker()).channel,
      queue: queues.priority,
      database,
      clock,
      logger,
      prefetch: 1,
      handler: cardJobs(worker()),
    });
    await relay.publishBatch();
    const ready = () => count("SELECT count(*) AS n FROM admit_card WHERE status = 'READY'");
    await vi.waitFor(async () => expect(await ready()).toBeGreaterThanOrEqual(5), {
      timeout: 30_000,
      interval: 50,
    });

    // One candidate whose card was already drawn, and one still waiting in the bulk queue, change their photo.
    const [drawn] = (
      await database.pool.query<{ candidate_id: string }>(
        "SELECT candidate_id FROM admit_card WHERE status = 'READY' ORDER BY candidate_id LIMIT 1",
      )
    ).rows;
    const waiting = candidates.at(-1)!;
    expect((await cardsOf(waiting))[0]!.status).toBe('QUEUED');
    const started = performance.now();
    await newPhoto(drawn!.candidate_id, 2);
    await newPhoto(waiting, 2);
    await relay.publishBatch();

    // Superseded at once (in the projection's transaction): the old QR token is invalidated by event.
    for (const id of [drawn!.candidate_id, waiting]) {
      const [v1, v2] = await cardsOf(id);
      expect(v1).toMatchObject({ status: 'SUPERSEDED', invalidReason: 'photo changed' });
      expect(v2).toMatchObject({ version: 2, photoVersion: 2 });
      expect((await jobOf(id, 2))!.priority).toBe('PRIORITY');
      expect(await eventsOf('AdmitCardInvalidated', id)).toEqual([
        {
          candidateId: id,
          cardVersion: 1,
          qrTokenHash: qrTokenHash(qrToken(QR_SECRET, id, 1)).toString('hex'),
          reason: 'SUPERSEDED',
          supersededBy: 2,
        },
      ]);
    }
    // The waiting card's bulk job will never draw it.
    expect((await jobOf(waiting, 1))!.status).toBe('CANCELLED');

    await vi.waitFor(
      async () => {
        for (const id of [drawn!.candidate_id, waiting]) {
          expect((await cardsOf(id))[1]!.status).toBe('READY');
        }
      },
      { timeout: 30_000, interval: 20 },
    );
    const reissueMs = Math.round(performance.now() - started);
    const bulkStillWaiting = await count(
      "SELECT count(*) AS n FROM admit_card WHERE version = 1 AND status IN ('QUEUED', 'GENERATING')",
    );
    // FR-CARD-008: the reissues did not wait for the bulk backlog.
    expect(bulkStillWaiting).toBeGreaterThan(0);

    await vi.waitFor(async () => expect(await ready()).toBe(SAMPLE), {
      timeout: 60_000,
      interval: 100,
    });
    await bulk.stop(1_000);
    await priority.stop(1_000);
    // One current card each; the waiting candidate's v1 was never drawn, the drawn one's v1 is kept but invalid.
    expect(await count('SELECT count(*) AS n FROM admit_card')).toBe(SAMPLE + 2);
    expect(store.writes.has(cardObjectKey(waiting, 1))).toBe(false);
    expect(store.writes.get(cardObjectKey(waiting, 2))).toBe(1);
    expect(store.writes.get(cardObjectKey(drawn!.candidate_id, 2))).toBe(1);
    for (const id of candidates.filter((c) => c !== waiting && c !== drawn!.candidate_id)) {
      expect(store.writes.has(cardObjectKey(id, 2))).toBe(false);
    }
    expect(await eventsOf('AdmitCardReady', waiting)).toHaveLength(1);
    await relay.publishBatch();
    process.stdout.write(
      `${JSON.stringify({ sample: SAMPLE, bulkDelayMs: BULK_DELAY_MS, reissueMs, bulkStillWaiting })}\n`,
    );
  }, 120_000);

  it('ignores a repeated or older photo event; two quick changes leave only the newest card current', async () => {
    const id = candidates[10]!;
    expect((await cardsOf(id)).map((c) => c.status)).toEqual(['READY']);
    await newPhoto(id, 2);
    await newPhoto(id, 3);
    expect((await cardsOf(id)).map((c) => [c.version, c.status, c.photoVersion])).toEqual([
      [1, 'SUPERSEDED', 1],
      [2, 'SUPERSEDED', 2],
      [3, 'QUEUED', 3],
    ]);
    expect((await jobOf(id, 2))!.status).toBe('CANCELLED');
    expect(
      (await eventsOf('AdmitCardInvalidated', id)).map((e) => [e.cardVersion, e.supersededBy]),
    ).toEqual([
      [1, 2],
      [2, 3],
    ]);
    const rows = await count('SELECT count(*) AS n FROM admit_card');
    const events = await count('SELECT count(*) AS n FROM outbox');
    // The same event again, and the older one late: nothing new.
    await newPhoto(id, 3);
    await newPhoto(id, 2);
    expect(await count('SELECT count(*) AS n FROM admit_card')).toBe(rows);
    expect(await count('SELECT count(*) AS n FROM outbox')).toBe(events);
    // The release and gap checker do not queue a second card for this candidate.
    expect(await release()).toBe(0);
  });

  it('reissues on a reallocation, withdraws with the seat, and issues again when seated again', async () => {
    const id = candidates[11]!;
    await seat(id, 2, 'C021:S1');
    expect((await cardsOf(id)).map((c) => [c.status, c.centreShiftId])).toEqual([
      ['SUPERSEDED', expect.any(String) as unknown],
      ['QUEUED', 'C021:S1'],
    ]);
    expect((await cardsOf(id))[0]!.invalidReason).toBe('seat changed');
    await seat(id, 3, null);
    expect((await cardsOf(id)).map((c) => c.status)).toEqual(['SUPERSEDED', 'WITHDRAWN']);
    expect((await eventsOf('AdmitCardInvalidated', id)).at(-1)).toMatchObject({
      cardVersion: 2,
      reason: 'WITHDRAWN',
    });
    expect((await eventsOf('AdmitCardInvalidated', id)).at(-1)).not.toHaveProperty('supersededBy');
    await seat(id, 4, 'C022:S1');
    expect((await cardsOf(id)).at(-1)).toMatchObject({ version: 3, status: 'QUEUED' });
    expect((await jobOf(id, 3))!.priority).toBe('PRIORITY');

    // A seat at a venue not known yet: superseded now; the gap checker queues the card once the venue arrives.
    await seat(id, 5, 'C029:S1');
    expect((await cardsOf(id)).map((c) => c.status)).toEqual([
      'SUPERSEDED',
      'WITHDRAWN',
      'SUPERSEDED',
    ]);
    const reconcile = (queuedMessages: number) =>
      reconcileCards({
        ...releaseDeps(),
        logger,
        staleAfterMs: 10 * 60_000,
        queuedMessages: () => Promise.resolve(queuedMessages),
      });
    expect((await reconcile(1)).queued).toBe(0);
    await venue('C029');
    expect((await reconcile(1)).queued).toBe(1);
    expect((await cardsOf(id)).at(-1)).toMatchObject({
      version: 4,
      status: 'QUEUED',
      centreShiftId: 'C029:S1',
    });
    // Still a reissue: queued on the priority queue, not behind the bulk run.
    expect((await jobOf(id, 4))!.priority).toBe('PRIORITY');
    const [job] = await database.db
      .select()
      .from(outbox)
      .where(and(eq(outbox.eventType, 'GenerateCard'), eq(outbox.aggregateId, `${id}:v4`)));
    expect(job!.jobQueue).toBe(queues.priority.name);
  });

  it('resends a lost reissue job on the priority queue, not behind the bulk run', async () => {
    const id = candidates[12]!;
    await newPhoto(id, 2);
    await relay.publishBatch(); // sent, and (with no worker running) never drawn
    clock.advance(11 * 60_000);
    const { resent } = await reconcileCards({
      ...releaseDeps(),
      logger,
      staleAfterMs: 10 * 60_000,
      queuedMessages: () => Promise.resolve(0),
    });
    expect(resent).toBeGreaterThanOrEqual(1);
    expect((await jobOf(id, 2))!.sends).toBe(2);
    const [job] = await database.db
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.eventType, 'GenerateCard'),
          eq(outbox.aggregateId, `${id}:v2`),
          eq(outbox.aggregateVersion, 2),
        ),
      );
    expect(job!.jobQueue).toBe(queues.priority.name);
  });

  it('reissues a card that a release batch commits while the photo changes (no card left out of date)', async () => {
    const id = await addCandidate(SAMPLE + 1);
    let change: Promise<unknown> | undefined;
    let changed = false;
    const lockWaiters = () =>
      count(
        "SELECT count(*) AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()",
      );
    // The release batch has prepared v1 from photo 1 and holds the exam's card lock; the photo changes meanwhile.
    const released = await releaseCards(
      {
        ...releaseDeps(),
        beforeBatchCommit: async () => {
          change ??= newPhoto(id, 2).then(() => (changed = true));
          // Hold the batch until the change waits for the lock (or, had it not waited, has finished).
          await vi.waitFor(
            async () => {
              if (!changed) expect(await lockWaiters()).toBeGreaterThan(0);
            },
            { timeout: 10_000, interval: 20 },
          );
        },
      },
      EXAM,
    );
    expect(released).toBe(1);
    await change;
    expect((await cardsOf(id)).map((c) => [c.version, c.status, c.photoVersion])).toEqual([
      [1, 'SUPERSEDED', 1],
      [2, 'QUEUED', 2],
    ]);
    expect((await jobOf(id, 2))!.priority).toBe('PRIORITY');
  });
});
