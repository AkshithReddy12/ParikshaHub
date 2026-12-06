import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  ManualClock,
  createDatabase,
  createLogger,
  runMigrations,
  runPlatformMigrations,
  type Database,
} from '@ph/platform';
import type { Envelope } from '@ph/platform/events';
import { closeInjected, createTestDatabase, inject, type TestDatabase } from '@ph/platform/testing';
import type { Express } from 'express';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPublicRead } from './app.js';
import { RedisQrCache } from './cache.js';
import { dropAfterCommit, project } from './projections.js';
import { tables } from './schema.js';

const REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379';
const logger = createLogger({ service: 'public-read-test', level: 'silent' });

/** A card's QR token as admitcard makes it (43 base64url characters) and its hash as the events carry it. */
const card = () => {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: createHash('sha256').update(token).digest('hex') };
};

describe('public-read: the admit-card QR check (needs the Postgres and Redis containers)', () => {
  const clock = new ManualClock('2027-01-30T10:00:00Z');
  const prefix = `test:qr:${randomUUID()}:`;
  const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 0, commandTimeout: 250 });
  const cache = new RedisQrCache(redis, logger, prefix);
  const handle = project({ clock, cache });
  let testDb: TestDatabase;
  let database: Database<typeof tables>;
  let app: Express;

  const deliver = (type: string, payload: object) =>
    database.db.transaction((tx) =>
      handle({ type, payload, aggregate: { type: 'AdmitCard', version: 1 } } as Envelope, {
        tx,
        attempt: 1,
        gap: false,
      }),
    );
  const ready = (candidateId: string, cardVersion: number, hash: string, extra: object = {}) =>
    deliver('AdmitCardReady', {
      candidateId,
      cardVersion,
      objectKey: `cards/${candidateId}/v${cardVersion}.pdf`,
      qrTokenHash: hash,
      maskedName: 'A. R.',
      centreShiftId: 'C001:S1',
      centreName: 'Government School C001',
      shiftId: 'S1',
      ...extra,
    });
  const invalidated = (
    candidateId: string,
    cardVersion: number,
    hash: string,
    reason = 'SUPERSEDED',
  ) =>
    deliver('AdmitCardInvalidated', {
      candidateId,
      cardVersion,
      qrTokenHash: hash,
      reason,
      ...(reason === 'SUPERSEDED' ? { supersededBy: cardVersion + 1 } : {}),
    });
  const check = async (token: string, on: Express = app) =>
    (await inject(on, { url: `/public/qr/${encodeURIComponent(token)}` })).json<
      Record<string, unknown>
    >();

  beforeAll(async () => {
    testDb = await createTestDatabase();
    database = createDatabase({ url: testDb.url, tables });
    await runPlatformMigrations(database);
    await runMigrations(database, fileURLToPath(new URL('../drizzle', import.meta.url)));
    app = buildPublicRead({ db: database.db, logger, cache, cacheTtlSeconds: 30 });
  });

  afterAll(async () => {
    await closeInjected(app);
    const keys = await redis.keys(`${prefix}*`);
    if (keys.length > 0) await redis.del(...keys);
    redis.disconnect();
    await database?.close();
    await testDb?.drop();
  });

  it('answers with the FR-CARD-010 fields only, and shows a superseded card invalid at once', async () => {
    const candidateId = randomUUID();
    const v1 = card();
    // Fields the public check must never show, even if an event carried them.
    await ready(candidateId, 1, v1.hash, { dob: '2001-04-12', photoKey: 'photos/x/v1.png' });
    const valid = await check(v1.token);
    expect(valid).toEqual({
      valid: true,
      status: 'VALID',
      cardVersion: 1,
      maskedName: 'A. R.',
      centre: 'Government School C001',
      shift: 'S1',
    });
    // The QR code's own text works too, and the answer is now cached.
    expect(await check(`PHCARD1:${v1.token}`)).toEqual(valid);
    expect(await redis.get(`${prefix}${v1.hash}`)).toBe(JSON.stringify(valid));

    // The photo changes: the invalidation drops the cached answer, so the next check (well inside 60 s) is invalid.
    await invalidated(candidateId, 1, v1.hash);
    expect(await check(v1.token)).toMatchObject({
      valid: false,
      status: 'SUPERSEDED',
      cardVersion: 1,
    });
    const v2 = card();
    await ready(candidateId, 2, v2.hash);
    expect(await check(v2.token)).toMatchObject({ valid: true, cardVersion: 2 });
    expect(await check(v1.token)).toMatchObject({ valid: false });

    // Withdrawn with the seat.
    await invalidated(candidateId, 2, v2.hash, 'WITHDRAWN');
    expect(await check(v2.token)).toMatchObject({ valid: false, status: 'WITHDRAWN' });
  });

  it('gives the same rows for duplicates and any order; a newer card retires older tokens', async () => {
    const candidateId = randomUUID();
    const [v1, v2, v3] = [card(), card(), card()];
    // The invalidation before the card's own Ready: invalid is final.
    await invalidated(candidateId, 1, v1.hash);
    await ready(candidateId, 1, v1.hash);
    await ready(candidateId, 1, v1.hash);
    expect(await check(v1.token)).toMatchObject({
      valid: false,
      status: 'SUPERSEDED',
      maskedName: 'A. R.',
    });
    // v2's invalidation is lost: v3's Ready retires it anyway.
    await ready(candidateId, 2, v2.hash);
    expect(await check(v2.token)).toMatchObject({ valid: true });
    await ready(candidateId, 3, v3.hash);
    expect(await check(v2.token)).toMatchObject({ valid: false, status: 'SUPERSEDED' });
    expect(await check(v3.token)).toMatchObject({ valid: true, cardVersion: 3 });
    // A late Ready for v2 does not bring it back.
    await ready(candidateId, 2, v2.hash);
    expect(await check(v2.token)).toMatchObject({ valid: false });
    const rows = await database.pool.query<{ n: string }>(
      'SELECT count(*) AS n FROM rm_qr WHERE candidate_id = $1',
      [candidateId],
    );
    expect(Number(rows.rows[0]!.n)).toBe(3);
  });

  it('drops the cached answer again after commit: a check racing the change cannot keep the old answer', async () => {
    const candidateId = randomUUID();
    const v1 = card();
    await ready(candidateId, 1, v1.hash);
    const drops = dropAfterCommit(cache);
    const racing = project({ clock, cache, onChanged: drops.record });
    const envelope = {
      eventId: randomUUID(),
      type: 'AdmitCardInvalidated',
      payload: { candidateId, cardVersion: 1, qrTokenHash: v1.hash, reason: 'SUPERSEDED' },
      aggregate: { type: 'AdmitCard', id: candidateId, version: 1 },
    } as unknown as Envelope;
    await database.db.transaction(async (tx) => {
      await racing(envelope, { tx, attempt: 1, gap: false });
      // A check between the in-transaction drop and the commit still reads (and caches) the committed VALID row.
      expect(await check(v1.token)).toMatchObject({ valid: true });
    });
    expect(await check(v1.token)).toMatchObject({ valid: true }); // the stale cached answer
    drops.onSettled('applied', envelope);
    await new Promise((r) => setTimeout(r, 50));
    expect(await check(v1.token)).toMatchObject({ valid: false, status: 'SUPERSEDED' });
  });

  it('says UNKNOWN for a token it does not know or a malformed one, the same way', async () => {
    expect(await check(card().token)).toEqual({ valid: false, status: 'UNKNOWN' });
    expect(await check('R000000123')).toEqual({ valid: false, status: 'UNKNOWN' });
    expect(await check(`${card().token}' OR 1=1`)).toEqual({ valid: false, status: 'UNKNOWN' });
    // An unknown token that later becomes a card: the cached UNKNOWN is dropped.
    const late = card();
    expect(await check(late.token)).toMatchObject({ status: 'UNKNOWN' });
    await ready(randomUUID(), 1, late.hash);
    expect(await check(late.token)).toMatchObject({ valid: true });
  });

  it('still answers from its database when Redis is down', async () => {
    const down = new Redis('redis://127.0.0.1:1', {
      maxRetriesPerRequest: 0,
      commandTimeout: 100,
      lazyConnect: true,
      enableOfflineQueue: false,
      retryStrategy: () => null,
    });
    const offline = buildPublicRead({
      db: database.db,
      logger,
      cache: new RedisQrCache(down, logger),
    });
    const known = card();
    await ready(randomUUID(), 1, known.hash);
    expect(await check(known.token, offline)).toMatchObject({ valid: true, status: 'VALID' });
    await closeInjected(offline);
    down.disconnect();
  });
});
