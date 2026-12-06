import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  FieldCipher,
  ManualClock,
  createDatabase,
  createLogger,
  runMigrations,
  runPlatformMigrations,
  signIdentity,
  type Database,
} from '@ph/platform';
import { Outbox, outbox, type Envelope } from '@ph/platform/events';
import { closeInjected, createTestDatabase, inject, type TestDatabase } from '@ph/platform/testing';
import { and, eq, sql } from 'drizzle-orm';
import type { Express } from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyFeeStatus, buildApplication } from './app.js';
import { project } from './projections.js';
import { application, photoVersion, tables } from './schema.js';
import { seedDemoExam } from './seed.js';
import { S3Store } from './storage.js';

const SECRET = 'internal-secret-for-tests';
const EXAM = `EXAM-TEST-${randomUUID().slice(0, 8)}`;
const mobileCipher = new FieldCipher('11'.repeat(32));
const idCipher = new FieldCipher('22'.repeat(32));

const png = (seed: string) =>
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from(`png ${seed}`),
  ]);
const pdf = (seed: string) => Buffer.from(`%PDF-1.4\n% ${seed}\n%%EOF\n`);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

describe('application (needs the Postgres and object store containers)', () => {
  let testDb: TestDatabase;
  let database: Database<typeof tables>;
  let app: Express;
  /** The presigned URL each upload was given, to try reusing it later. */
  const urls = new Map<string, string>();
  const store = new S3Store({
    endpoint: process.env.S3_ENDPOINT ?? 'http://localhost:8333',
    publicEndpoint: process.env.S3_ENDPOINT ?? 'http://localhost:8333',
    region: 'us-east-1',
    forcePathStyle: true,
    accessKeyId: process.env.S3_ACCESS_KEY ?? 'ph_application_local',
    secretAccessKey: process.env.S3_SECRET_KEY ?? 'ph_application_local_secret',
    bucket: process.env.S3_BUCKET_APPLICATION ?? 'ph-application',
  });
  const clock = new ManualClock('2026-12-05T10:00:00Z');

  const candidate = () =>
    signIdentity({ userId: randomUUID(), role: 'CANDIDATE', candidateId: randomUUID() }, SECRET);

  /** Asks for an upload slot and PUTs the bytes to object storage like the browser does. */
  async function upload(
    headers: Record<string, string>,
    purpose: 'PHOTO' | 'SIGNATURE' | 'DOCUMENT',
    body: Buffer,
    contentType: string,
    docType?: string,
    declared: Buffer = body,
  ) {
    const slot = await inject(app, {
      method: 'POST',
      url: '/me/uploads',
      headers,
      payload: { purpose, docType, contentType, bytes: declared.length, sha256: sha(declared) },
    });
    expect(slot.statusCode).toBe(201);
    const { uploadId, url } = slot.json<{ uploadId: string; url: string }>();
    urls.set(uploadId, url);
    const put = await fetch(url, { method: 'PUT', headers: { 'content-type': contentType }, body });
    expect(put.status).toBe(200);
    return uploadId;
  }

  const form = (photoUploadId: string, signatureUploadId: string, extra: object = {}) => ({
    fullName: 'Asha Rao',
    dob: '2001-04-12',
    gender: 'FEMALE',
    guardianName: 'Ravi Rao',
    mobile: '9876543210',
    photoIdType: 'AADHAAR',
    photoIdNumber: '123412341234',
    category: 'GEN',
    districtPrefs: ['D01', 'D02', 'D03'],
    postPrefs: ['P01'],
    whatsappCapable: true,
    photoUploadId,
    signatureUploadId,
    ...extra,
  });

  const submit = (headers: Record<string, string>, body: object, key = randomUUID()) =>
    inject(app, {
      method: 'POST',
      url: '/me/application',
      headers: { ...headers, 'idempotency-key': key },
      payload: body,
    });

  /** Photo, signature and the two always-required documents. */
  async function readyCandidate() {
    const headers = candidate();
    const seed = randomUUID();
    const photo = await upload(headers, 'PHOTO', png(`photo ${seed}`), 'image/png');
    const signature = await upload(headers, 'SIGNATURE', png(`sig ${seed}`), 'image/png');
    for (const docType of ['MARKS_10TH', 'PHOTO_ID']) {
      const uploadId = await upload(
        headers,
        'DOCUMENT',
        pdf(`${docType} ${seed}`),
        'application/pdf',
        docType,
      );
      const attached = await inject(app, {
        method: 'POST',
        url: '/me/documents',
        headers,
        payload: { docType, uploadId },
      });
      expect(attached.statusCode).toBe(201);
    }
    return { headers, photo, signature };
  }

  beforeAll(async () => {
    testDb = await createTestDatabase();
    database = createDatabase({ url: testDb.url, tables });
    await runPlatformMigrations(database);
    await runMigrations(database, fileURLToPath(new URL('../drizzle', import.meta.url)));
    await seedDemoExam(database.db, EXAM);
    app = buildApplication({
      db: database.db,
      clock,
      logger: createLogger({ service: 'application-test', level: 'silent' }),
      identitySecret: SECRET,
      outbox: new Outbox({ producer: 'application', clock }),
      store,
      mobileCipher,
      idCipher,
      examId: EXAM,
    });
  });

  afterAll(async () => {
    await closeInjected(app);
    await database?.close();
    await testDb?.drop();
  });

  it('submits once with verified uploads: roll number, encrypted PII, one ApplicationSubmitted', async () => {
    const { headers, photo, signature } = await readyCandidate();
    const key = randomUUID();
    const first = await submit(headers, form(photo, signature), key);
    expect(first.statusCode).toBe(201);
    const body = first.json<{
      applicationId: string;
      rollNo: string;
      mobileMasked: string;
      feeStatus: string;
    }>();
    expect(body.rollNo).toMatch(/^R\d{8}$/);
    expect(body.mobileMasked).toMatch(/3210$/);
    expect(body.mobileMasked).not.toContain('98765');
    expect(body.feeStatus).toBe('DUE');

    // Same key: same answer. New key: refused, still one application and one event.
    const replay = await submit(headers, form(photo, signature), key);
    expect(replay.json()).toEqual(body);
    expect((await submit(headers, form(photo, signature))).json()).toMatchObject({
      error: { code: 'ALREADY_SUBMITTED' },
    });

    const events = await database.db
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.eventType, 'ApplicationSubmitted'),
          eq(outbox.aggregateId, body.applicationId),
        ),
      );
    expect(events).toHaveLength(1);
    const payload = events[0]!.payload as { mobileEnc: string; photoKey: string; rollNo: string };
    expect(mobileCipher.decrypt(Buffer.from(payload.mobileEnc, 'base64'))).toBe('9876543210');
    expect(payload.photoKey).toBe(`photos/${body.applicationId}/v1.png`);
    expect(JSON.stringify(payload)).not.toContain('123412341234');

    const [row] = await database.db
      .select()
      .from(application)
      .where(eq(application.id, body.applicationId));
    expect(idCipher.decrypt(row!.photoIdEnc)).toBe('123412341234');
    expect(row!.photoIdEnc.toString('latin1')).not.toContain('123412341234');
    // submitted_at cannot be rewritten.
    const rewrite = await database.db
      .execute(sql`UPDATE application SET submitted_at = now() WHERE id = ${body.applicationId}`)
      .then(
        () => 'allowed',
        () => 'refused',
      );
    expect(rewrite).toBe('refused');

    // FeePaid from payment marks it paid.
    await database.db.transaction((tx) =>
      applyFeeStatus('PAID')(
        { payload: { sourceId: body.applicationId, kind: 'EXAM_FEE' } } as unknown as Envelope,
        {
          tx,
          attempt: 1,
          gap: false,
        },
      ),
    );
    expect((await inject(app, { url: '/me/application', headers })).json()).toMatchObject({
      feeStatus: 'PAID',
    });
  });

  it('refuses a photo whose stored bytes are not what was declared, or not really an image', async () => {
    const { headers, signature } = await readyCandidate();
    const declared = png('declared');
    // Same length, different bytes.
    const swapped = Buffer.from(declared);
    swapped[swapped.length - 1] = swapped[swapped.length - 1]! ^ 0xff;
    const photo = await upload(headers, 'PHOTO', swapped, 'image/png', undefined, declared);
    const res = await submit(headers, form(photo, signature));
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ error: { code: 'UPLOAD_NOT_VERIFIED' } });

    // A PDF declared (and hashed) as a PNG.
    const fake = pdf('not an image');
    const sniffed = await upload(headers, 'PHOTO', fake, 'image/png');
    expect((await submit(headers, form(sniffed, signature))).json()).toMatchObject({
      error: { code: 'UPLOAD_NOT_VERIFIED' },
    });

    // A slot never PUT to.
    const empty = await inject(app, {
      method: 'POST',
      url: '/me/uploads',
      headers,
      payload: {
        purpose: 'PHOTO',
        contentType: 'image/png',
        bytes: 20,
        sha256: sha(png('never sent')),
      },
    });
    const missing = await submit(
      headers,
      form(empty.json<{ uploadId: string }>().uploadId, signature),
    );
    expect(missing.json()).toMatchObject({ error: { code: 'UPLOAD_NOT_VERIFIED' } });
  });

  it('asks for the caste certificate when a reserved category is claimed, and hides uploads from others', async () => {
    const { headers, photo, signature } = await readyCandidate();
    const res = await submit(
      headers,
      form(photo, signature, { category: 'SC', feeWaiverClaimed: true }),
    );
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ error: { code: 'DOCUMENTS_MISSING' } });
    expect(JSON.stringify(res.json())).toContain('CASTE');

    // Another candidate cannot submit with these upload ids.
    const other = await submit(candidate(), form(photo, signature));
    expect(other.statusCode).toBe(422);
    expect(other.json()).toMatchObject({ error: { code: 'UPLOAD_NOT_FOUND' } });

    const caste = await upload(
      headers,
      'DOCUMENT',
      pdf(`caste ${randomUUID()}`),
      'application/pdf',
      'CASTE',
    );
    await inject(app, {
      method: 'POST',
      url: '/me/documents',
      headers,
      payload: { docType: 'CASTE', uploadId: caste },
    });
    expect(
      (await submit(headers, form(photo, signature, { category: 'SC', feeWaiverClaimed: true })))
        .statusCode,
    ).toBe(201);
  });

  it('never lets a verified file change: no new upload URL for it, and an old URL cannot touch the final object', async () => {
    const headers = candidate();
    const original = png(`photo ${randomUUID()}`);
    const photo = await upload(headers, 'PHOTO', original, 'image/png');
    const oldUrl = urls.get(photo)!;
    // Uploads land on an incoming key, never on the final one.
    expect(new URL(oldUrl).pathname).toContain(`/incoming/${photo}`);
    const signature = await upload(headers, 'SIGNATURE', png(`sig ${randomUUID()}`), 'image/png');
    for (const docType of ['MARKS_10TH', 'PHOTO_ID']) {
      const uploadId = await upload(
        headers,
        'DOCUMENT',
        pdf(`${docType} ${randomUUID()}`),
        'application/pdf',
        docType,
      );
      await inject(app, {
        method: 'POST',
        url: '/me/documents',
        headers,
        payload: { docType, uploadId },
      });
    }
    const submitted = await submit(headers, form(photo, signature));
    expect(submitted.statusCode).toBe(201);
    const finalKey = `photos/${submitted.json<{ applicationId: string }>().applicationId}/v1.png`;
    expect(sha((await store.read(finalKey, 1_000_000))!)).toBe(sha(original));

    // Asking for the same file again gives no URL.
    const again = await inject(app, {
      method: 'POST',
      url: '/me/uploads',
      headers,
      payload: {
        purpose: 'PHOTO',
        contentType: 'image/png',
        bytes: original.length,
        sha256: sha(original),
      },
    });
    expect(again.json()).toEqual({
      uploadId: photo,
      url: null,
      expiresAt: null,
      alreadyUploaded: true,
    });

    // The old URL (still within its 15 minutes) writes other bytes of the same size: the final photo is unchanged.
    const swapped = Buffer.from(original);
    swapped[swapped.length - 1] = swapped[swapped.length - 1]! ^ 0xff;
    const put = await fetch(oldUrl, {
      method: 'PUT',
      headers: { 'content-type': 'image/png' },
      body: swapped,
    });
    expect(put.status).toBe(200);
    expect(sha((await store.read(finalKey, 1_000_000))!)).toBe(sha(original));
  });

  it('closes on the platform clock after the deadline', async () => {
    const { headers, photo, signature } = await readyCandidate();
    clock.set('2027-01-15T18:30:00Z'); // 16 Jan 00:00 IST, just after 15 Jan 23:59:59 IST
    const res = await submit(headers, form(photo, signature));
    expect(res.statusCode).toBe(423);
    expect(res.json()).toMatchObject({ error: { code: 'WINDOW_CLOSED' } });
  });

  it('changes the photo after the deadlines until the photo cutoff: new version, audit, one event each (D-08)', async () => {
    clock.set('2026-12-05T10:00:00Z');
    const { headers, photo, signature } = await readyCandidate();
    const submitted = await submit(headers, form(photo, signature));
    expect(submitted.statusCode).toBe(201);
    const { applicationId } = submitted.json<{ applicationId: string }>();
    const [row] = await database.db
      .select()
      .from(application)
      .where(eq(application.id, applicationId));
    const deliver = (type: string, payload: object) =>
      database.db.transaction((tx) =>
        project({ type, payload, aggregate: { version: 1 } } as Envelope, {
          tx,
          attempt: 1,
          gap: false,
        }),
      );
    const change = (uploadId: string, key = randomUUID(), as = headers) =>
      inject(app, {
        method: 'PUT',
        url: '/me/application/photo',
        headers: { ...as, 'idempotency-key': key },
        payload: { uploadId },
      });
    const changes = () =>
      database.db
        .select()
        .from(outbox)
        .where(
          and(eq(outbox.eventType, 'CandidatePhotoChanged'), eq(outbox.aggregateId, applicationId)),
        );

    // After the correction deadline (25 Jan); the seat and its shift time arrive from allocation and catalog.
    clock.set('2027-01-30T10:00:00Z');
    await deliver('AllocationChanged', {
      candidateId: row!.candidateId,
      examId: EXAM,
      allocationVersion: 1,
      runId: randomUUID(),
      centreShiftId: 'C001:S1',
      seatKind: 'GENERAL',
      active: true,
      reason: 'BASE_RUN',
    });
    // Seated, but the shift's start time has not arrived yet: the cutoff is unknown, so a change is refused (not
    // treated as "no cutoff", which would allow changes up to and during the exam).
    const early = await inject(app, {
      method: 'POST',
      url: '/me/uploads',
      headers,
      payload: { purpose: 'PHOTO', contentType: 'image/png', bytes: 20, sha256: sha(png('z')) },
    });
    expect(early.statusCode).toBe(503);
    expect(early.json()).toMatchObject({ error: { code: 'CUTOFF_UNKNOWN' } });
    expect((await change(photo)).json()).toMatchObject({ error: { code: 'CUTOFF_UNKNOWN' } });
    expect((await inject(app, { url: '/me/application', headers })).json()).toMatchObject({
      deadlines: { photoCutoffAt: null },
    });
    await deliver('CentreShiftConfigured', {
      centreShiftId: 'C001:S1',
      examId: EXAM,
      centreCode: 'C001',
      shiftId: 'S1',
      venue: { name: 'School', address: 'Road', startsAt: '2027-02-14T04:00:00.000Z' },
      version: 1,
    });
    const cutoff = '2027-02-12T04:00:00.000Z';
    expect((await inject(app, { url: '/me/application', headers })).json()).toMatchObject({
      photoVersion: 1,
      deadlines: { photoCutoffAt: cutoff },
    });

    // Other uploads stay closed; a photo is allowed.
    const signatureSlot = await inject(app, {
      method: 'POST',
      url: '/me/uploads',
      headers,
      payload: { purpose: 'SIGNATURE', contentType: 'image/png', bytes: 20, sha256: sha(png('x')) },
    });
    expect(signatureSlot.statusCode).toBe(423);
    const second = await upload(headers, 'PHOTO', png(`second ${randomUUID()}`), 'image/png');
    const key = randomUUID();
    const changed = await change(second, key);
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toEqual({
      photoVersion: 2,
      changed: true,
      cardReissue: 'QUEUED_PRIORITY',
      photoCutoffAt: cutoff,
    });
    // A retry with the same key: the same answer, no second version.
    expect((await change(second, key)).json()).toEqual(changed.json());
    const [event] = await changes();
    expect(event).toMatchObject({ aggregateType: 'CandidatePhoto', aggregateVersion: 2 });
    expect(event!.payload).toEqual({
      applicationId,
      candidateId: row!.candidateId,
      examId: EXAM,
      photoKey: `photos/${applicationId}/v2.png`,
      photoVersion: 2,
    });
    // The same photo again (new key): nothing changes.
    expect((await change(second)).json()).toMatchObject({
      photoVersion: 2,
      changed: false,
      cardReissue: 'NONE',
    });
    expect(await changes()).toHaveLength(1);
    // Someone else cannot use this upload.
    expect((await change(second, randomUUID(), candidate())).statusCode).toBe(404);

    // Two quick changes: each gets its own version, and the last one is the photo on record.
    const [third, fourth] = [
      await upload(headers, 'PHOTO', png(`third ${randomUUID()}`), 'image/png'),
      await upload(headers, 'PHOTO', png(`fourth ${randomUUID()}`), 'image/png'),
    ];
    const both = await Promise.all([change(third), change(fourth)]);
    expect(both.map((r) => r.json<{ photoVersion: number }>().photoVersion).sort()).toEqual([3, 4]);
    expect((await changes()).map((e) => e.aggregateVersion).sort()).toEqual([2, 3, 4]);
    const history = await database.db
      .select()
      .from(photoVersion)
      .where(eq(photoVersion.applicationId, applicationId))
      .orderBy(photoVersion.version);
    expect(history.map((h) => h.version)).toEqual([1, 2, 3, 4]);
    // Audited: each change records the photo it replaced and who made it.
    expect(history[1]).toMatchObject({
      previousKey: `photos/${applicationId}/v1.png`,
      objectKey: `photos/${applicationId}/v2.png`,
    });
    expect(history[3]!.previousKey).toBe(history[2]!.objectKey);
    expect(history.slice(1).every((h) => h.changedBy)).toBe(true);
    const [latest] = await database.db
      .select()
      .from(application)
      .where(eq(application.id, applicationId));
    expect(latest).toMatchObject({ photoVersion: 4, photoKey: history[3]!.objectKey, version: 1 });

    // At the cutoff (48 hours before the shift): refused, both the upload and the change.
    const late = await upload(headers, 'PHOTO', png(`late ${randomUUID()}`), 'image/png');
    clock.set(cutoff);
    const refused = await change(late);
    expect(refused.statusCode).toBe(423);
    expect(refused.json()).toMatchObject({ error: { code: 'PHOTO_CUTOFF_PASSED' } });
    const slot = await inject(app, {
      method: 'POST',
      url: '/me/uploads',
      headers,
      payload: { purpose: 'PHOTO', contentType: 'image/png', bytes: 20, sha256: sha(png('y')) },
    });
    expect(slot.statusCode).toBe(423);
    expect(await changes()).toHaveLength(3);
  });
});
