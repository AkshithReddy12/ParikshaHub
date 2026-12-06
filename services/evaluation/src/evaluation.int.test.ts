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
  type Role,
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
import { prng, randomResponses, rollNo } from '@ph/sim-hub';
import { and, asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildEvaluation } from './app.js';
import {
  scoreChunk,
  scoringJobs,
  type EvaluationDatabase,
  type EvaluationDeps,
} from './evaluation.js';
import { normalise, resultHash } from './normalise.js';
import { project } from './projections.js';
import { keyVersion, mark, normalisationVersion, saga, scoringRun, tables } from './schema.js';
import { OPTIONS, QUESTIONS, quartersToMarks, scoreSheet, type KeyQuestion } from './scoring.js';

/**
 * Scenario 10 at sample size: an exam of three shifts, 30 sheets each, real Postgres and RabbitMQ. A provisional key
 * scores every sheet and normalises the exam; a revised key for one shift (3 answers changed, 1 question dropped)
 * re-scores that shift once, although the scoring worker is killed halfway, and normalisation is recomputed; each
 * candidate's explanation lists the 4 questions and the change to their marks.
 */
const AMQP_URL = process.env.TEST_AMQP_URL ?? 'amqp://ph:ph_local_only@localhost:5672';
const SECRET = 'internal-secret-for-tests';
const PER_SHIFT = 30;
const SHIFTS = ['S1', 'S2', 'S3'];
const CHUNK = 8;
const CHANGED = [5, 10, 15];
const DROPPED = 20;
const logger = createLogger({ service: 'evaluation-test', level: 'silent' });

const baseKey = (seed: number): KeyQuestion[] => {
  const next = prng(seed);
  return Array.from({ length: QUESTIONS }, () => ({
    accepted: [OPTIONS[Math.floor(next() * 4)]!],
    dropped: false,
  }));
};
const body = (key: readonly KeyQuestion[]) =>
  key.map((q, i) => ({ qNo: i + 1, accepted: [...q.accepted], dropped: q.dropped }));

interface Candidate {
  readonly candidateId: string;
  readonly rollNo: string;
  readonly shiftId: string;
  readonly sheetId: string;
  readonly responses: string[];
}

describe('Scenario 10: revised answer key (needs Postgres and RabbitMQ)', () => {
  const run = `t${randomBytes(3).toString('hex')}`;
  const exam = `EX${randomBytes(3).toString('hex')}`;
  const scoringQueue = { name: `${run}.scoring.chunks`, retryDelaysMs: [50, 50, 50] };
  const clock = new ManualClock('2027-03-01T10:00:00Z');
  const out = new Outbox({ producer: 'evaluation', clock });
  const keys = Object.fromEntries(SHIFTS.map((s, i) => [s, baseKey(100 + i)]));
  const candidates: Candidate[] = SHIFTS.flatMap((shiftId, s) =>
    Array.from({ length: PER_SHIFT }, (_v, i) => {
      const n = 1 + s * 1_000 + i;
      return {
        candidateId: randomUUID(),
        rollNo: rollNo(n),
        shiftId,
        sheetId: randomUUID(),
        responses: randomResponses(n * 7 + s),
      };
    }),
  );
  let testDb: TestDatabase;
  let database: EvaluationDatabase;
  let server: Server;
  let base: string;
  let relay: OutboxRelay;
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
  const deps = (extra: Partial<EvaluationDeps> = {}): EvaluationDeps => ({
    clock,
    logger,
    outbox: out,
    scoringQueue: scoringQueue.name,
    chunkSize: CHUNK,
    ...extra,
  });
  const count = async (query: string, params: unknown[] = []) =>
    Number((await database.pool.query<{ n: string }>(query, params)).rows[0]!.n);
  // In the order they were written: without ORDER BY, Postgres may return a row the relay has since updated last.
  const events = (type: string) =>
    database.db.select().from(outbox).where(eq(outbox.eventType, type)).orderBy(asc(outbox.seq));
  const as = (role: Role, extra: { candidateId?: string } = {}) =>
    signIdentity({ userId: randomUUID(), role, ...extra }, SECRET);
  const controller = as('CONTROLLER');
  const api = async <T = Record<string, unknown>>(
    method: string,
    path: string,
    headers: Record<string, string>,
    payload?: unknown,
  ) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { ...headers, 'content-type': 'application/json' },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    return { status: res.status, body: (await res.json()) as T };
  };
  const publish = (status: string, reason: string, shifts: Record<string, KeyQuestion[]>) =>
    api(
      'POST',
      '/admin/answer-keys',
      { ...controller, 'idempotency-key': randomUUID() },
      {
        examId: exam,
        status,
        reason,
        shifts: Object.entries(shifts).map(([shiftId, k]) => ({ shiftId, questions: body(k) })),
      },
    );
  /** Delivers an event to the projection as the consumer would. */
  const deliver = async (type: string, aggregateId: string, payload: unknown) => {
    const envelope: Envelope = {
      eventId: randomUUID(),
      type,
      schemaVersion: '1.0',
      occurredAt: clock.now().toISOString(),
      producer: 'test',
      traceId: randomBytes(16).toString('hex'),
      aggregate: { type: 'X', id: aggregateId, version: 1 },
      payload,
    };
    await database.db.transaction((tx) =>
      project(deps())(envelope, { tx, attempt: 1, gap: false }),
    );
  };
  const sheetAccepted = (c: Candidate, readable = true) =>
    deliver('SheetAccepted', c.sheetId, {
      sheetId: c.sheetId,
      examId: exam,
      shiftId: c.shiftId,
      rollNo: c.rollNo,
      sheetSerial: '1',
      sha256: randomBytes(32).toString('hex'),
      objectKey: `sheets/${c.rollNo}.png`,
      responses: c.responses,
      readable,
    });
  const sagaDone = (sagaId: string) =>
    vi.waitFor(
      async () => {
        const [s] = await database.db.select().from(saga).where(eq(saga.id, sagaId));
        expect(s?.state).toBe('DONE');
        return s!;
      },
      { timeout: 60_000, interval: 100 },
    );
  const worker = async (extra: Partial<EvaluationDeps> = {}) => {
    const b = await broker();
    const consumer = await consume({
      channel: b.channel,
      queue: scoringQueue,
      database,
      clock,
      logger,
      prefetch: 1,
      handler: scoringJobs(deps(extra)),
      onSettled: () => relay.wake(),
    });
    return { broker: b, consumer };
  };

  beforeAll(async () => {
    testDb = await createTestDatabase();
    database = createDatabase({ url: testDb.url, tables, maxConnections: 12 });
    await runPlatformMigrations(database);
    await runMigrations(database, fileURLToPath(new URL('../drizzle', import.meta.url)));
    const { channel } = await broker();
    await declareQueue(channel, scoringQueue, [
      { exchange: EXCHANGES.jobs, routingKeys: [scoringQueue.name] },
    ]);
    relay = new OutboxRelay({
      database,
      channel: (await broker()).channel,
      producer: 'evaluation',
      clock,
      idleMs: 50,
    });
    relay.start();
    const app = buildEvaluation({
      ...deps(),
      db: database.db,
      identitySecret: SECRET,
      onRecorded: () => relay.wake(),
    });
    server = await listen(app, 0, '127.0.0.1');
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    for (const c of candidates) {
      await deliver('ApplicationSubmitted', c.candidateId, {
        candidateId: c.candidateId,
        examId: exam,
        rollNo: c.rollNo,
      });
    }
  }, 60_000);

  afterAll(async () => {
    await relay?.stop();
    if (server) await closeServer(server);
    const channel = brokers[0]?.channel;
    if (channel) {
      await channel.deleteQueue(scoringQueue.name).catch(() => undefined);
      await channel.deleteQueue(deadLetterQueueName(scoringQueue.name)).catch(() => undefined);
      for (let n = 1; n <= 3; n++) {
        await channel.deleteQueue(retryQueueName(scoringQueue.name, n)).catch(() => undefined);
      }
    }
    for (const b of brokers) await b.close().catch(() => undefined);
    await database?.close();
    await testDb?.drop();
  });

  let firstHash = '';

  it('scores every sheet once against the provisional keys, published together, and normalises the exam', async () => {
    for (const c of candidates) await sheetAccepted(c);
    // A sheet the machine could not read is kept for review, not scored.
    const unreadable: Candidate = {
      ...candidates[0]!,
      rollNo: rollNo(9_999),
      sheetId: randomUUID(),
      shiftId: 'S2',
    };
    await sheetAccepted(unreadable, false);

    const started = performance.now();
    const published = await publish('PROVISIONAL', 'Provisional key', keys);
    expect(published.status).toBe(201);
    const { sagaId, versions } = published.body as {
      sagaId: string;
      versions: { shiftId: string; number: number; chunks: number; changedQuestions: null }[];
    };
    expect(versions.map((v) => [v.shiftId, v.number, v.chunks, v.changedQuestions])).toEqual(
      SHIFTS.map((s) => [s, 1, Math.ceil(PER_SHIFT / CHUNK), null]),
    );
    // FR-KEY-006: one publication, one batch for every shift.
    expect(
      new Set((await database.db.select().from(keyVersion)).map((k) => k.publishBatch)).size,
    ).toBe(1);

    const w = await worker();
    const done = await sagaDone(sagaId);
    const seconds = (performance.now() - started) / 1000;
    await w.consumer.stop();
    expect(done.outcome).toMatchObject({ number: 1 });
    // Publish to normalised, one worker, chunks of 8: the sample's timing (operations.md §5).
    process.stdout.write(
      `${JSON.stringify({
        sheets: SHIFTS.length * PER_SHIFT,
        chunks: SHIFTS.length * Math.ceil(PER_SHIFT / CHUNK),
        seconds: Math.round(seconds * 1000) / 1000,
        sheetsPerSecond: Math.round((SHIFTS.length * PER_SHIFT) / seconds),
      })}
`,
    );

    // One mark per sheet, as the rules say, and none for the unreadable sheet.
    const marks = await database.db.select().from(mark);
    expect(marks).toHaveLength(SHIFTS.length * PER_SHIFT);
    const bySheet = new Map(marks.map((m) => [m.sheetId, m]));
    for (const c of candidates) {
      const expected = scoreSheet(c.responses, keys[c.shiftId]!);
      expect(bySheet.get(c.sheetId)).toMatchObject({
        rawQuarters: expected.rawQuarters,
        outcomes: expected.outcomes,
        scoringRuleVersion: 'v1',
      });
    }
    expect(bySheet.has(unreadable.sheetId)).toBe(false);
    expect(await events('SheetScored')).toHaveLength(SHIFTS.length * PER_SHIFT);
    expect(await events('ScoringRunCompleted')).toHaveLength(3);

    // The normalisation matches the formula over the same raw marks, and records its inputs.
    const [v1] = await database.db.select().from(normalisationVersion);
    const local = normalise(
      candidates.map((c) => ({
        id: c.sheetId,
        shiftId: c.shiftId,
        rawQuarters: scoreSheet(c.responses, keys[c.shiftId]!).rawQuarters,
      })),
    );
    expect(v1!.shiftStats).toEqual(local.shiftStats);
    expect(v1!.overallStats).toEqual(local.overall);
    const hash = resultHash(
      local.marks.map((m) => ({
        ...m,
        rollNo: candidates.find((c) => c.sheetId === m.id)!.rollNo,
      })),
    );
    expect(v1!.resultHash.equals(hash)).toBe(true);
    firstHash = hash.toString('hex');
    expect(
      await count('SELECT count(*) AS n FROM normalised_mark WHERE normalisation_version_id = $1', [
        v1!.id,
      ]),
    ).toBe(90);
    expect(
      await count('SELECT count(*) AS n FROM normalised_mark WHERE candidate_id IS NULL'),
    ).toBe(0);
  }, 90_000);

  it('re-scores only the revised shift, once per sheet, although the worker is killed halfway', async () => {
    const revised = keys.S1!.map((q, i) => {
      const n = i + 1;
      if (CHANGED.includes(n)) {
        return {
          accepted: [OPTIONS[(OPTIONS.indexOf(q.accepted[0] as 'A') + 1) % 4]!],
          dropped: false,
        };
      }
      if (n === DROPPED) return { accepted: [], dropped: true };
      return q;
    });
    const published = await publish(
      'REVISED',
      'Objections upheld: Q5, Q10, Q15 changed; Q20 dropped',
      {
        S1: revised,
      },
    );
    expect(published.status).toBe(201);
    const { sagaId, versions } = published.body as {
      sagaId: string;
      versions: { runId: string; number: number; changedQuestions: number[] }[];
    };
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({ number: 2, changedQuestions: [5, 10, 15, 20] });
    const runId = versions[0]!.runId;
    const [published2] = await events('AnswerKeyVersionPublished').then((e) => e.slice(-1));
    expect(published2!.payload).toMatchObject({
      versions: [
        {
          shiftId: 'S1',
          number: 2,
          changedQuestions: expect.arrayContaining([
            expect.objectContaining({ q: 20, to: 'DROPPED', dropped: true }),
          ]) as unknown,
        },
      ],
    });

    // Worker 1 dies while holding its second chunk: marks written, nothing committed, the job not acknowledged.
    let chunks = 0;
    let killed: Promise<void> | undefined;
    const first = await worker({
      onChunkScored: () => {
        if (++chunks < 2) return;
        killed ??= first.broker.connection.close().catch(() => undefined);
        throw new Error('worker killed');
      },
    });
    await vi.waitFor(() => expect(killed).toBeDefined(), { timeout: 30_000 });
    await killed;
    await first.consumer.stop(1_000).catch(() => undefined);
    const doneChunks = () =>
      count("SELECT count(*) AS n FROM scoring_chunk WHERE run_id = $1 AND status = 'DONE'", [
        runId,
      ]);
    expect(await doneChunks()).toBe(1);

    const second = await worker();
    const done = await sagaDone(sagaId);
    await second.consumer.stop();
    expect(done.outcome).toMatchObject({ number: 2 });
    expect(await doneChunks()).toBe(Math.ceil(PER_SHIFT / CHUNK));

    // Every S1 sheet scored once against the new version; the old marks kept; other shifts untouched.
    const [v2] = await database.db
      .select()
      .from(keyVersion)
      .where(
        eq(
          keyVersion.id,
          (published.body as { versions: { keyVersionId: string }[] }).versions[0]!.keyVersionId,
        ),
      );
    const newMarks = await database.db.select().from(mark).where(eq(mark.keyVersionId, v2!.id));
    expect(newMarks).toHaveLength(PER_SHIFT);
    expect(new Set(newMarks.map((m) => m.sheetId)).size).toBe(PER_SHIFT);
    expect(await count('SELECT count(*) AS n FROM mark')).toBe(
      SHIFTS.length * PER_SHIFT + PER_SHIFT,
    );
    const [run2] = await database.db.select().from(scoringRun).where(eq(scoringRun.id, runId));
    expect(run2).toMatchObject({ status: 'COMPLETED', sheetCount: PER_SHIFT });
    expect(
      (await events('ScoringRunCompleted')).filter((e) => e.aggregateId === runId),
    ).toHaveLength(1);
    expect(
      (await events('SheetScored')).filter(
        (e) => (e.payload as { keyVersionId: string }).keyVersionId === v2!.id,
      ),
    ).toHaveLength(PER_SHIFT);

    // A duplicate job for a finished chunk does nothing.
    await database.db.transaction((tx) => scoreChunk(tx, deps(), runId, 0));
    expect(await count('SELECT count(*) AS n FROM mark WHERE key_version_id = $1', [v2!.id])).toBe(
      PER_SHIFT,
    );

    // Normalisation recomputed against S1's new key; S2 and S3 still on their first.
    const [n2] = await database.db
      .select()
      .from(normalisationVersion)
      .where(and(eq(normalisationVersion.examId, exam), eq(normalisationVersion.number, 2)));
    expect(n2!.keyVersions.S1).toBe(v2!.id);
    expect(n2!.reason).toMatch(/Q20 dropped/);
    expect(n2!.resultHash.toString('hex')).not.toBe(firstHash);
    expect(
      await count('SELECT count(*) AS n FROM normalised_mark WHERE normalisation_version_id = $1', [
        n2!.id,
      ]),
    ).toBe(90);

    // Each S1 candidate's explanation: the 4 questions, and how the raw and normalised marks changed.
    for (const c of candidates.filter((x) => x.shiftId === 'S1')) {
      const me = await api<{
        exams: {
          revisions: {
            questions: { q: number; change: string }[];
            raw: { from: string; to: string; change: string };
          }[];
          normalised: { normalisationVersion: number; normalised: string; change?: string }[];
        }[];
      }>('GET', '/me/marks', as('CANDIDATE', { candidateId: c.candidateId }));
      expect(me.status).toBe(200);
      const [explained] = me.body.exams;
      const [revision] = explained!.revisions;
      expect(revision!.questions.map((q) => q.q)).toEqual([5, 10, 15, 20]);
      const before = scoreSheet(c.responses, keys.S1!).rawQuarters;
      const after = scoreSheet(c.responses, revised).rawQuarters;
      expect(revision!.raw).toMatchObject({
        from: quartersToMarks(before),
        to: quartersToMarks(after),
      });
      const sum = revision!.questions.reduce((a, q) => a + Number(q.change) * 4, 0);
      expect(sum).toBe(after - before);
      expect(explained!.normalised.map((n) => n.normalisationVersion)).toEqual([1, 2]);
      const [n1v, n2v] = explained!.normalised;
      expect(Math.round((Number(n2v!.normalised) - Number(n1v!.normalised)) * 100)).toBe(
        Math.round(Number(n2v!.change) * 100),
      );
    }
    // An S2 candidate has no revision.
    const s2 = candidates.find((x) => x.shiftId === 'S2')!;
    const theirs = await api<{ exams: { revisions: unknown[]; marks: unknown[] }[] }>(
      'GET',
      '/me/marks',
      as('CANDIDATE', { candidateId: s2.candidateId }),
    );
    expect(theirs.body.exams[0]).toMatchObject({ revisions: [], marks: [expect.anything()] });
  }, 120_000);

  it('scores a sheet that arrives after the key on arrival, and normalises again on request', async () => {
    const late: Candidate = {
      candidateId: randomUUID(),
      rollNo: rollNo(5_000),
      shiftId: 'S3',
      sheetId: randomUUID(),
      responses: randomResponses(5_000),
    };
    await deliver('ApplicationSubmitted', late.candidateId, {
      candidateId: late.candidateId,
      examId: exam,
      rollNo: late.rollNo,
    });
    await sheetAccepted(late);
    const [m] = await database.db.select().from(mark).where(eq(mark.sheetId, late.sheetId));
    expect(m?.rawQuarters).toBe(scoreSheet(late.responses, keys.S3!).rawQuarters);

    const requested = await api<{ sagaId: string }>(
      'POST',
      '/admin/normalisation',
      { ...controller, 'idempotency-key': randomUUID() },
      { examId: exam, reason: 'Late sheet from hub 3' },
    );
    expect(requested.status).toBe(202);
    const w = await worker();
    const done = await sagaDone(requested.body.sagaId);
    await w.consumer.stop();
    expect(done.outcome).toMatchObject({ number: 3 });
    expect(
      await count('SELECT count(*) AS n FROM normalised_mark WHERE candidate_id = $1', [
        late.candidateId,
      ]),
    ).toBe(1);

    const admin = await api<{
      rollNo: string;
      marks: unknown[];
      normalised: { normalised: string }[];
    }>('GET', `/admin/marks?examId=${exam}&rollNo=${late.rollNo}`, as('BOARD_ADMIN'));
    expect(admin.status).toBe(200);
    expect(admin.body.normalised.map((n) => n.normalised)).toHaveLength(1);
    const progress = await api<{ runs: { status: string }[]; normalisation: { number: number } }>(
      'GET',
      `/admin/scoring?examId=${exam}`,
      as('BOARD_ADMIN'),
    );
    expect(progress.body.runs.map((r) => r.status)).toEqual(Array(4).fill('COMPLETED'));
    expect(progress.body.normalisation.number).toBe(3);
  }, 90_000);

  it('refuses a revision of a shift without a key, a key after FINAL, a short key, and other roles', async () => {
    expect((await publish('REVISED', 'No such shift yet', { S9: keys.S1! })).body).toMatchObject({
      error: { code: 'NO_KEY_TO_REVISE' },
    });
    const final = await publish('FINAL', 'Final key for S2', { S2: keys.S2! });
    expect(final.status).toBe(201);
    const again = await publish('REVISED', 'After the final key', { S2: keys.S2!, S3: keys.S3! });
    expect(again.status).toBe(409);
    // FR-KEY-006: nothing of a refused publication is kept, not even the S3 version.
    expect(await count("SELECT count(*) AS n FROM key_version WHERE shift_id = 'S3'")).toBe(1);

    const short = await api(
      'POST',
      '/admin/answer-keys',
      { ...controller, 'idempotency-key': randomUUID() },
      {
        examId: exam,
        status: 'REVISED',
        reason: 'Too short',
        shifts: [{ shiftId: 'S3', questions: body(keys.S3!).slice(0, 149) }],
      },
    );
    expect(short.status).toBe(422);
    const both = await api(
      'POST',
      '/admin/answer-keys',
      { ...controller, 'idempotency-key': randomUUID() },
      {
        examId: exam,
        status: 'REVISED',
        reason: 'Dropped and answered',
        shifts: [
          {
            shiftId: 'S3',
            questions: body(keys.S3!).map((q, i) => (i === 0 ? { ...q, dropped: true } : q)),
          },
        ],
      },
    );
    expect(both.status).toBe(422);

    // The same request with the same key is answered once.
    const headers = { ...controller, 'idempotency-key': randomUUID() };
    const payload = {
      examId: exam,
      status: 'REVISED',
      reason: 'Same twice',
      shifts: [{ shiftId: 'S3', questions: body(keys.S3!) }],
    };
    const one = await api('POST', '/admin/answer-keys', headers, payload);
    const two = await api('POST', '/admin/answer-keys', headers, payload);
    expect(one.status).toBe(201);
    expect(two.body).toEqual(one.body);
    expect(await count("SELECT count(*) AS n FROM key_version WHERE shift_id = 'S3'")).toBe(2);

    expect((await publish('PROVISIONAL', 'No shifts', {})).status).toBe(422);
    for (const role of ['BOARD_ADMIN', 'CANDIDATE', 'SUBJECT_EXPERT'] as const) {
      const r = await api(
        'POST',
        '/admin/answer-keys',
        { ...as(role), 'idempotency-key': randomUUID() },
        payload,
      );
      expect(r.status).toBe(403);
    }
    expect((await api('GET', '/me/marks', as('BOARD_ADMIN'))).status).toBe(403);
    expect((await api('GET', `/admin/scoring?examId=${exam}`, as('CANDIDATE'))).status).toBe(403);
  });

  it('scores every sheet once when sheets arrive while a key is published and two workers score', async () => {
    const arriving: Candidate[] = Array.from({ length: 40 }, (_v, i) => ({
      candidateId: randomUUID(),
      rollNo: rollNo(7_000 + i),
      shiftId: 'S4',
      sheetId: randomUUID(),
      responses: randomResponses(7_000 + i),
    }));
    const workers = [await worker(), await worker()];
    const [early, late] = [arriving.slice(0, 20), arriving.slice(20)];
    for (const c of early) await sheetAccepted(c);
    const s4 = baseKey(400);
    const [published] = await Promise.all([
      publish('PROVISIONAL', 'Key for S4', { S4: s4 }),
      ...late.map((c) => sheetAccepted(c)),
    ]);
    expect(published.status).toBe(201);
    const { sagaId, versions } = published.body as {
      sagaId: string;
      versions: { keyVersionId: string; runId: string }[];
    };
    await sagaDone(sagaId);
    for (const w of workers) await w.consumer.stop();
    const marks = await database.db
      .select()
      .from(mark)
      .where(eq(mark.keyVersionId, versions[0]!.keyVersionId));
    expect(marks).toHaveLength(arriving.length);
    expect(new Set(marks.map((m) => m.sheetId)).size).toBe(arriving.length);
    for (const c of arriving) {
      expect(marks.find((m) => m.sheetId === c.sheetId)?.rawQuarters).toBe(
        scoreSheet(c.responses, s4).rawQuarters,
      );
    }
    const [r] = await database.db
      .select()
      .from(scoringRun)
      .where(eq(scoringRun.id, versions[0]!.runId));
    expect(r).toMatchObject({ status: 'COMPLETED', sheetCount: arriving.length });
  }, 90_000);
});
