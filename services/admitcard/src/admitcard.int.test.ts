import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import {
  ManualClock,
  createDatabase,
  createLogger,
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
  type Consumer,
  type Envelope,
} from '@ph/platform/events';
import { closeInjected, createTestDatabase, inject, type TestDatabase } from '@ph/platform/testing';
import { eq } from 'drizzle-orm';
import type { Express } from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildAdmitCard } from './app.js';
import {
  CardInputsPendingError,
  cardJobs,
  generateCard,
  reconcileCards,
  releaseCards,
  type AdmitCardDatabase,
  type WorkerDeps,
} from './cards.js';
import { samplePng } from './png.js';
import { project } from './projections.js';
import { cardObjectKey, qrToken, qrTokenHash } from './render.js';
import { admitCard, cardCandidate, cardJob, tables } from './schema.js';
import { S3CardStore, type CardStore } from './storage.js';

/**
 * Scenario 4 at sample size: 30 seated candidates, real Postgres, RabbitMQ and object store. The card worker is
 * killed halfway; a new one finishes. READY = seated, one object per card version, no job completed twice.
 */
const AMQP_URL = process.env.TEST_AMQP_URL ?? 'amqp://ph:ph_local_only@localhost:5672';
const S3_ENDPOINT = process.env.S3_ENDPOINT ?? 'http://localhost:8333';
const SECRET = 'internal-secret-for-tests';
const QR_SECRET = 'qr-secret-for-tests-only';
const EXAM = `EXAM-${randomBytes(3).toString('hex')}`;
const SAMPLE = 30;
const logger = createLogger({ service: 'admitcard-test', level: 'silent' });

const s3 = (accessKeyId: string, secretAccessKey: string) =>
  new S3Client({
    endpoint: S3_ENDPOINT,
    region: 'us-east-1',
    forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey },
  });

/** Counts writes per key on top of the real store. */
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

describe('Scenario 4: admit cards (needs the Postgres, RabbitMQ and object store containers)', () => {
  const run = `t${randomBytes(3).toString('hex')}`;
  const bulkQueue = { name: `${run}.cards.bulk`, retryDelaysMs: [50, 50, 50] };
  const clock = new ManualClock('2027-01-25T10:00:00Z');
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
  const uploads = s3(
    process.env.S3_ACCESS_KEY ?? 'ph_application_local',
    process.env.S3_SECRET_KEY ?? 'ph_application_local_secret',
  );
  let testDb: TestDatabase;
  let database: AdmitCardDatabase;
  let api: Express;
  const brokers: Broker[] = [];
  const candidates: { candidateId: string; identity: Record<string, string> }[] = [];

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
    priorityQueue: `${run}.cards.priority`,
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
  const release = () =>
    releaseCards(
      { database, clock, outbox: out, qrSecret: QR_SECRET, bulkQueue: bulkQueue.name },
      EXAM,
      'controller',
    );
  const count = async (query: string) =>
    Number((await database.pool.query<{ n: string }>(query)).rows[0]!.n);
  const cards = () => database.db.select().from(admitCard);

  const uploadImages = async (candidateId: string, i: number) => {
    for (const [key, body] of [
      [`photos/${candidateId}/1.png`, samplePng(240, 300, i)],
      [`signatures/${candidateId}/1.png`, samplePng(240, 80, i + 1000)],
    ] as const) {
      await uploads.send(
        new PutObjectCommand({
          Bucket: 'ph-application',
          Key: key,
          Body: body,
          ContentType: 'image/png',
        }),
      );
    }
  };
  /** The full-state application payload (ApplicationSubmitted and ApplicationCorrected). */
  const application = (candidateId: string, i: number, fullName = `Candidate ${i} Kumar`) => ({
    applicationId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    candidateId,
    examId: EXAM,
    rollNo: `R${String(i).padStart(9, '0')}`,
    submittedAt: '2026-12-10T10:00:00.000Z',
    fullName,
    dob: '2001-04-09',
    gender: 'FEMALE',
    guardianName: 'Suresh Kumar',
    photoIdType: 'AADHAAR',
    photoIdLast4: '4321',
    needsGroundFloor: i % 10 === 0,
    needsScribe: i % 30 === 0,
    photoKey: `photos/${candidateId}/1.png`,
    photoVersion: 1,
    signatureKey: `signatures/${candidateId}/1.png`,
  });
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
      districtCode: 'D01',
      shiftId: 'S1',
      generalSeats: 400,
      groundFloorSeats: 30,
      scribeSlots: 10,
      status: 'ACTIVE',
      venue: {
        name: `Government School ${c}`,
        address: `${c} School Road, District 1`,
        startsAt: '2027-02-14T04:00:00.000Z',
        reportingAt: '2027-02-14T02:30:00.000Z',
        gateClosesAt: '2027-02-14T03:30:00.000Z',
      },
      version: 1,
    });
  const cardOf = async (candidateId: string) =>
    (await database.db.select().from(admitCard).where(eq(admitCard.candidateId, candidateId)))[0];
  const cardsOf = (candidateId: string) =>
    database.db
      .select()
      .from(admitCard)
      .where(eq(admitCard.candidateId, candidateId))
      .orderBy(admitCard.version);

  /** One candidate as allocation and application describe them, with a photo and signature in the upload bucket. */
  async function seatCandidate(i: number, photo = true, centreShiftId = `C01${i % 3}:S1`) {
    const candidateId = randomUUID();
    if (photo) await uploadImages(candidateId, i);
    await deliver('ApplicationSubmitted', application(candidateId, i));
    await seat(candidateId, 1, centreShiftId);
    const identity = signIdentity({ userId: randomUUID(), role: 'CANDIDATE', candidateId }, SECRET);
    return { candidateId, identity };
  }

  beforeAll(async () => {
    testDb = await createTestDatabase();
    database = createDatabase({ url: testDb.url, tables, maxConnections: 8 });
    await runPlatformMigrations(database);
    await runMigrations(database, fileURLToPath(new URL('../drizzle', import.meta.url)));
    for (let c = 0; c < 3; c++) await venue(`C01${c}`);
    for (let i = 1; i <= SAMPLE; i++) candidates.push(await seatCandidate(i));
    const { channel } = await broker();
    await declareQueue(channel, bulkQueue, [
      { exchange: EXCHANGES.jobs, routingKeys: [bulkQueue.name] },
    ]);
    api = buildAdmitCard({ db: database.db, clock, logger, identitySecret: SECRET, store });
  }, 60_000);

  afterAll(async () => {
    await closeInjected(api);
    const channel = brokers[0]?.channel;
    if (channel) {
      await channel.deleteQueue(bulkQueue.name).catch(() => undefined);
      await channel.deleteQueue(deadLetterQueueName(bulkQueue.name)).catch(() => undefined);
      for (let n = 1; n <= 3; n++) {
        await channel.deleteQueue(retryQueueName(bulkQueue.name, n)).catch(() => undefined);
      }
    }
    for (const b of brokers) await b.close().catch(() => undefined);
    await database?.close();
    await testDb?.drop();
  });

  it('queues one job per seated candidate on release, for the controller only; releasing again adds nothing', async () => {
    const boardAdmin = signIdentity({ userId: randomUUID(), role: 'BOARD_ADMIN' }, SECRET);
    const post = (headers: Record<string, string>) =>
      inject(api, {
        method: 'POST',
        url: '/admin/admit-cards/release',
        headers: { ...headers, 'idempotency-key': randomUUID() },
        payload: { examId: EXAM },
      });
    expect((await post(boardAdmin)).statusCode).toBe(403);
    expect((await post(candidates[0]!.identity)).statusCode).toBe(403);
    expect(await release()).toBe(SAMPLE);
    expect(await release()).toBe(0);
    expect(await count("SELECT count(*) AS n FROM admit_card WHERE status = 'QUEUED'")).toBe(
      SAMPLE,
    );
    expect(await count('SELECT count(*) AS n FROM card_job')).toBe(SAMPLE);
    const jobs = await database.db
      .select()
      .from(outbox)
      .where(eq(outbox.eventType, 'GenerateCard'));
    expect(jobs).toHaveLength(SAMPLE);
    expect(jobs[0]!.jobQueue).toBe(bulkQueue.name);
    // The QR token hash is stored, never the token.
    const [first] = await cards();
    expect(first!.qrTokenHash.equals(qrTokenHash(qrToken(QR_SECRET, first!.candidateId, 1)))).toBe(
      true,
    );
    const status = await inject(api, { url: '/me/admit-card', headers: candidates[0]!.identity });
    expect(status.json()).toMatchObject({ status: 'QUEUED', version: 1, priority: 'BULK' });
  });

  it('survives a worker killed halfway: READY = seated, one object per card, no job completed twice', async () => {
    const relayBroker = await broker();
    const relay = new OutboxRelay({
      database,
      channel: relayBroker.channel,
      producer: 'admitcard',
      clock,
    });
    const started = performance.now();
    const heapBefore = process.memoryUsage().heapUsed;
    let peakRss = 0;
    const sampleMemory = () => {
      peakRss = Math.max(peakRss, process.memoryUsage().rss);
    };

    // Worker 1 dies while holding its 15th card: the PDF is written, READY is not committed, the job is not acked.
    const doomed = await broker();
    let stored = 0;
    let killed: Promise<void> | undefined;
    const first: Consumer = await consume({
      channel: doomed.channel,
      queue: bulkQueue,
      database,
      clock,
      logger,
      prefetch: 4,
      handler: cardJobs(
        worker({
          onStored: () => {
            sampleMemory();
            if (++stored < 15) return;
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
    const halfway = await count("SELECT count(*) AS n FROM admit_card WHERE status = 'READY'");
    expect(halfway).toBeGreaterThan(0);
    expect(halfway).toBeLessThan(SAMPLE);

    // Worker 2 picks up the unacknowledged jobs.
    const second = await consume({
      channel: (await broker()).channel,
      queue: bulkQueue,
      database,
      clock,
      logger,
      prefetch: 4,
      handler: cardJobs(worker({ onStored: sampleMemory })),
    });
    await vi.waitFor(
      async () =>
        expect(await count("SELECT count(*) AS n FROM admit_card WHERE status = 'READY'")).toBe(
          SAMPLE,
        ),
      { timeout: 60_000, interval: 200 },
    );
    const elapsed = performance.now() - started;
    await second.stop(1_000);

    const ready = await cards();
    const keys = ready.map((c) => c.objectKey);
    expect(new Set(keys).size).toBe(SAMPLE);
    for (const c of ready) {
      expect(c.objectKey).toBe(cardObjectKey(c.candidateId, c.version));
      const bytes = await store.readCard(c.objectKey!);
      expect(createHash('sha256').update(bytes!).digest().equals(c.sha256!)).toBe(true);
    }
    // Only the jobs in flight on the killed worker (at most its prefetch) were written twice, to the same key.
    expect([...store.writes.values()].filter((n) => n > 2)).toEqual([]);
    expect([...store.writes.values()].filter((n) => n > 1).length).toBeLessThanOrEqual(4);
    expect(await count("SELECT count(*) AS n FROM card_job WHERE status = 'DONE'")).toBe(SAMPLE);
    const readyEvents = await database.db
      .select()
      .from(outbox)
      .where(eq(outbox.eventType, 'AdmitCardReady'));
    expect(readyEvents).toHaveLength(SAMPLE);
    expect(new Set(readyEvents.map((e) => e.aggregateId)).size).toBe(SAMPLE);
    expect(readyEvents[0]!.payload).toMatchObject({
      cardVersion: 1,
      maskedName: expect.stringMatching(/^C\. K\.$/) as unknown,
    });
    await relay.publishBatch(); // the AdmitCardReady events have no queue here; just empty the outbox

    const bytes = await store.readCard(keys[0]!);
    process.stdout.write(
      `${JSON.stringify({
        sample: SAMPLE,
        seconds: Math.round(elapsed) / 1000,
        cardsPerSecond: Math.round((SAMPLE / elapsed) * 1000 * 10) / 10,
        pdfKiB: Math.round(bytes!.length / 102.4) / 10,
        heapGrowthMiB: Math.round((process.memoryUsage().heapUsed - heapBefore) / 1048576),
        peakRssMiB: Math.round(peakRss / 1048576),
      })}\n`,
    );
  }, 120_000);

  it('skips a duplicate job for a card already READY: nothing written, nothing emitted', async () => {
    const [c] = await cards();
    const writesBefore = [...store.writes.values()].reduce((a, b) => a + b, 0);
    const eventsBefore = await count(
      "SELECT count(*) AS n FROM outbox WHERE event_type = 'AdmitCardReady'",
    );
    await database.db.transaction((tx) => generateCard(worker(), c!.candidateId, c!.version, tx));
    expect([...store.writes.values()].reduce((a, b) => a + b, 0)).toBe(writesBefore);
    expect(
      await count("SELECT count(*) AS n FROM outbox WHERE event_type = 'AdmitCardReady'"),
    ).toBe(eventsBefore);
    expect(
      (
        await database.db.select().from(admitCard).where(eq(admitCard.candidateId, c!.candidateId))
      )[0]!.status,
    ).toBe('READY');
  });

  it('gives each candidate a short-lived link to their own card only (invariant 10, FR-CARD-012)', async () => {
    const [a, b] = candidates;
    const download = await inject(api, {
      method: 'POST',
      url: '/me/admit-card/download',
      headers: a!.identity,
    });
    expect(download.statusCode).toBe(200);
    const link = download.json<{ url: string; version: number; expiresAt: string }>();
    expect(link.version).toBe(1);
    expect(link.url).toContain(`cards/${a!.candidateId}/v1.pdf`);
    expect(link.url).toContain('X-Amz-Expires=300');
    const pdf = Buffer.from(await (await fetch(link.url)).arrayBuffer());
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    // B's session only ever reaches B's card; a candidate id in the request is ignored.
    const other = await inject(api, {
      method: 'POST',
      url: `/me/admit-card/download?candidateId=${a!.candidateId}`,
      headers: b!.identity,
      payload: { candidateId: a!.candidateId },
    });
    expect(other.json<{ url: string }>().url).toContain(`cards/${b!.candidateId}/`);
    expect(other.json<{ url: string }>().url).not.toContain(a!.candidateId);
    // Someone without a seat has nothing to download; staff sessions are refused.
    const unseated = signIdentity(
      { userId: randomUUID(), role: 'CANDIDATE', candidateId: randomUUID() },
      SECRET,
    );
    expect((await inject(api, { url: '/me/admit-card', headers: unseated })).json()).toMatchObject({
      status: 'NOT_ALLOCATED',
    });
    expect(
      (await inject(api, { method: 'POST', url: '/me/admit-card/download', headers: unseated }))
        .statusCode,
    ).toBe(409);
    const controller = signIdentity({ userId: randomUUID(), role: 'CONTROLLER' }, SECRET);
    expect(
      (await inject(api, { method: 'POST', url: '/me/admit-card/download', headers: controller }))
        .statusCode,
    ).toBe(403);
    const summary = await inject(api, {
      url: `/admin/admit-cards?examId=${EXAM}`,
      headers: controller,
    });
    expect(summary.json()).toMatchObject({ seated: SAMPLE, cards: { READY: SAMPLE } });
  });

  it('fills gaps: a newly seated candidate gets a card, a lost job is resent once the queues are empty', async () => {
    const late = await seatCandidate(SAMPLE + 1);
    const deps = {
      database,
      clock,
      outbox: out,
      logger,
      qrSecret: QR_SECRET,
      bulkQueue: bulkQueue.name,
      staleAfterMs: 60_000,
    };
    expect(await reconcileCards({ ...deps, queuedMessages: () => Promise.resolve(0) })).toEqual({
      queued: 1,
      resent: 0,
    });
    // Its job is lost (never delivered): ten minutes on, with jobs still queued nothing is resent; once empty, it is.
    clock.advance(10 * 60_000);
    expect(await reconcileCards({ ...deps, queuedMessages: () => Promise.resolve(7) })).toEqual({
      queued: 0,
      resent: 0,
    });
    expect(await reconcileCards({ ...deps, queuedMessages: () => Promise.resolve(0) })).toEqual({
      queued: 0,
      resent: 1,
    });
    const [job] = await database.db
      .select()
      .from(cardJob)
      .where(eq(cardJob.candidateId, late.candidateId));
    expect(job!.sends).toBe(2);
    await database.db.transaction((tx) => generateCard(worker(), late.candidateId, 1, tx));
    expect(
      (
        await database.db
          .select()
          .from(admitCard)
          .where(eq(admitCard.candidateId, late.candidateId))
      )[0]!.status,
    ).toBe('READY');
  });

  it('retries a card whose photo is not there yet, and fails it (job closed) only on the last delivery', async () => {
    const slow = await seatCandidate(SAMPLE + 2, false);
    const broken = await seatCandidate(SAMPLE + 3, false);
    await releaseCards(
      { database, clock, outbox: out, qrSecret: QR_SECRET, bulkQueue: bulkQueue.name },
      EXAM,
    );
    // Not the last delivery: the job throws for the retry ladder; the card stays GENERATING, its job open.
    await expect(
      database.db.transaction((tx) => generateCard(worker(), slow.candidateId, 1, tx)),
    ).rejects.toThrow(CardInputsPendingError);
    expect((await cardOf(slow.candidateId))!.status).toBe('GENERATING');
    // The upload becomes readable; the retry draws the card.
    await uploadImages(slow.candidateId, SAMPLE + 2);
    await database.db.transaction((tx) => generateCard(worker(), slow.candidateId, 1, tx));
    expect((await cardOf(slow.candidateId))!.status).toBe('READY');

    // Still missing on the last delivery: FAILED with the reason, the job closed, and the admin count shows it.
    await database.db.transaction((tx) =>
      generateCard(worker(), broken.candidateId, 1, tx, { lastAttempt: true }),
    );
    const card = await cardOf(broken.candidateId);
    expect(card).toMatchObject({ status: 'FAILED', objectKey: null });
    expect(card!.error).toMatch(/photo or signature/);
    const [job] = await database.db
      .select()
      .from(cardJob)
      .where(eq(cardJob.candidateId, broken.candidateId));
    expect(job).toMatchObject({ status: 'FAILED' });
    const controller = signIdentity({ userId: randomUUID(), role: 'CONTROLLER' }, SECRET);
    expect(
      (await inject(api, { url: `/admin/admit-cards?examId=${EXAM}`, headers: controller })).json(),
    ).toMatchObject({ failed: 1, cards: { FAILED: 1 } });
    // Invariant 8 in the database: one current card per candidate.
    await expect(
      database.pool.query(
        `INSERT INTO admit_card (candidate_id, version, exam_id, status, allocation_version, centre_shift_id,
                                 photo_version, qr_token_hash, queued_at)
         VALUES ($1, 2, $2, 'QUEUED', 1, 'C010:S1', 1, $3, now())`,
        [broken.candidateId, EXAM, randomBytes(32)],
      ),
    ).rejects.toThrow(/one_current_card/);
  });

  it('cards a candidate whose venue arrives after the release', async () => {
    const early = await seatCandidate(SAMPLE + 4, true, 'C099:S1');
    const deps = {
      database,
      clock,
      outbox: out,
      logger,
      qrSecret: QR_SECRET,
      bulkQueue: bulkQueue.name,
      staleAfterMs: 24 * 3600_000,
      queuedMessages: () => Promise.resolve(1),
    };
    expect((await reconcileCards(deps)).queued).toBe(0);
    expect(await cardOf(early.candidateId)).toBeUndefined();
    await venue('C099');
    expect((await reconcileCards(deps)).queued).toBe(1);
    await database.db.transaction((tx) => generateCard(worker(), early.candidateId, 1, tx));
    expect((await cardOf(early.candidateId))!.status).toBe('READY');
  });

  it('never hands out a card for a seat, name or photo that has since changed: it is reissued (invariant 8, FR-CARD-006)', async () => {
    const statusOf = async (c: { identity: Record<string, string> }) => {
      const shown = (await inject(api, { url: '/me/admit-card', headers: c.identity })).json<{
        status: string;
      }>().status;
      const download = await inject(api, {
        method: 'POST',
        url: '/me/admit-card/download',
        headers: c.identity,
      });
      return { shown, download: download.statusCode, body: download.json<{ status?: string }>() };
    };
    const [, , moved, renamed, rephotographed] = candidates;
    for (const c of [moved, renamed, rephotographed]) {
      expect((await statusOf(c!)).shown).toBe('READY');
    }

    // A newer seat: the old card is superseded at once and the next version queued; nothing to download until drawn.
    await seat(moved!.candidateId, 2, 'C012:S1');
    expect(await statusOf(moved!)).toMatchObject({
      shown: 'QUEUED',
      download: 409,
      body: { status: 'QUEUED' },
    });
    expect((await cardsOf(moved!.candidateId)).map((c) => c.status)).toEqual([
      'SUPERSEDED',
      'QUEUED',
    ]);
    // The seat withdrawn.
    await seat(moved!.candidateId, 3, null);
    expect(await statusOf(moved!)).toMatchObject({ shown: 'WITHDRAWN', download: 409 });

    // A corrected name (application version 2); a late replay of the original does not undo it.
    const i = candidates.indexOf(renamed!) + 1;
    await deliver(
      'ApplicationCorrected',
      application(renamed!.candidateId, i, 'Corrected Name'),
      2,
    );
    await deliver('ApplicationSubmitted', application(renamed!.candidateId, i), 1);
    const [subject] = await database.db
      .select()
      .from(cardCandidate)
      .where(eq(cardCandidate.candidateId, renamed!.candidateId));
    expect(subject).toMatchObject({ version: 2, printable: { fullName: 'Corrected Name' } });
    expect(await statusOf(renamed!)).toMatchObject({ shown: 'QUEUED', download: 409 });
    expect((await cardsOf(renamed!.candidateId)).map((c) => c.candidateVersion)).toEqual([1, 2]);

    // A new photo.
    await deliver('CandidatePhotoChanged', {
      applicationId: randomUUID(),
      candidateId: rephotographed!.candidateId,
      photoKey: `photos/${rephotographed!.candidateId}/2.png`,
      photoVersion: 2,
    });
    expect(await statusOf(rephotographed!)).toMatchObject({ shown: 'QUEUED', download: 409 });
    expect((await cardsOf(rephotographed!.candidateId)).map((c) => c.photoVersion)).toEqual([1, 2]);
    // Others are untouched.
    expect((await statusOf(candidates[0]!)).shown).toBe('READY');
  });
});
