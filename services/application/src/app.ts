import { createHash, randomUUID } from 'node:crypto';
import {
  HttpError,
  createHttpApp,
  idempotent,
  jsonBody,
  mask,
  notFound,
  requireIdempotencyKey,
  requireIdentity,
  type Clock,
  type FieldCipher,
  type HealthRegistry,
  type Identity,
} from '@ph/platform';
import type { Handler, Outbox, Tx } from '@ph/platform/events';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Express, Request } from 'express';
import type { Logger } from 'pino';
import { z } from 'zod';
import {
  application,
  applicationDocument,
  applicationWindow,
  candidateApplication,
  candidateSeat,
  documentType,
  photoVersion,
  shiftStart,
  upload,
  type tables,
} from './schema.js';
import { sniffContentType, type ObjectStore } from './storage.js';

export type ApplicationDb = NodePgDatabase<typeof tables>;

export const APPLICATION_SUBMITTED = 'ApplicationSubmitted';
export const CANDIDATE_PHOTO_CHANGED = 'CandidatePhotoChanged';
const MAX_BYTES = 2 * 1024 * 1024;
const UPLOAD_TTL_SECONDS = 15 * 60;

export interface ApplicationDeps {
  readonly db: ApplicationDb;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly identitySecret: string;
  readonly outbox: Outbox;
  readonly store: ObjectStore;
  /** Mobile numbers: key shared only with notification (events.md `mobileEnc`). */
  readonly mobileCipher: FieldCipher;
  /** Government ID numbers: this service only (FR-APP-014). */
  readonly idCipher: FieldCipher;
  /** The exam candidates apply to (one exam per deployment for now). */
  readonly examId: string;
  readonly health?: HealthRegistry;
  readonly onCommitted?: () => void;
}

// ------------------------------------------------------------------ Request shapes (openapi.yaml)

const code = z.string().regex(/^[A-Z0-9_-]{2,20}$/, 'must be an upper-case code');
const distinct = (values: readonly string[]) => new Set(values).size === values.length;

export const applicationInput = z
  .object({
    fullName: z.string().trim().min(2).max(100),
    dob: z.iso.date(),
    gender: z.enum(['FEMALE', 'MALE', 'OTHER']),
    guardianName: z.string().trim().min(2).max(100),
    mobile: z.string().regex(/^[6-9][0-9]{9}$/, 'must be a 10-digit Indian mobile number'),
    photoIdType: z.enum(['AADHAAR', 'VOTER_ID', 'PAN', 'PASSPORT', 'DRIVING_LICENCE']),
    photoIdNumber: z.string().regex(/^[A-Za-z0-9]{6,20}$/, 'must be 6-20 letters or digits'),
    category: z.enum(['GEN', 'OBC', 'EWS', 'SC', 'ST']),
    feeWaiverClaimed: z.boolean().default(false),
    districtPrefs: z.array(code).length(3).refine(distinct, 'must be three different districts'),
    postPrefs: z.array(code).min(1).max(5).refine(distinct, 'must be different posts'),
    needsGroundFloor: z.boolean().default(false),
    needsScribe: z.boolean().default(false),
    whatsappCapable: z.boolean(),
    photoUploadId: z.uuid(),
    signatureUploadId: z.uuid(),
  })
  .refine((a) => !a.needsScribe || a.needsGroundFloor, {
    path: ['needsGroundFloor'],
    message: 'a scribe seat is a ground-floor seat (D-03)',
  });

const uploadInput = z
  .object({
    purpose: z.enum(['PHOTO', 'SIGNATURE', 'DOCUMENT']),
    docType: code.optional(),
    contentType: z.enum(['image/jpeg', 'image/png', 'application/pdf']),
    bytes: z.number().int().min(1).max(MAX_BYTES),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .refine((u) => (u.purpose === 'DOCUMENT') === (u.docType !== undefined), {
    path: ['docType'],
    message: 'required for documents, and only for documents',
  })
  .refine((u) => u.purpose === 'DOCUMENT' || u.contentType !== 'application/pdf', {
    path: ['contentType'],
    message: 'photos and signatures must be JPEG or PNG',
  });

const attachInput = z.object({ docType: code, uploadId: z.uuid() });

const photoInput = z.object({ uploadId: z.uuid() });

// ------------------------------------------------------------------ Helpers

const windowClosed = (what: string) => new HttpError(423, 'WINDOW_CLOSED', `${what} is closed`);
const cutoffPassed = (cutoff: Date) =>
  new HttpError(
    423,
    'PHOTO_CUTOFF_PASSED',
    `Photo changes closed at ${cutoff.toISOString()}, before your exam shift`,
  );
const unprocessable = (codeName: string, message: string, details?: object[]) =>
  new HttpError(422, codeName, message, details);

const candidateOf = (req: Request): string => {
  const identity = req.identity as Identity;
  if (!identity.candidateId)
    throw new HttpError(403, 'FORBIDDEN', 'Only candidates have applications');
  return identity.candidateId;
};

/** Where the browser PUTs a slot's file; verify() copies the checked bytes to the final key. */
const incomingKey = (uploadId: string) => `incoming/${uploadId}`;

const extension = (contentType: string) => (contentType === 'image/png' ? 'png' : 'jpg');

function objectKey(
  applicationId: string,
  purpose: string,
  docType: string,
  version: number,
  type: string,
) {
  if (purpose === 'PHOTO') return `photos/${applicationId}/v${version}.${extension(type)}`;
  if (purpose === 'SIGNATURE') return `signatures/${applicationId}/v${version}.${extension(type)}`;
  return `docs/${applicationId}/${docType}/v${version}`;
}

type ApplicationRow = typeof application.$inferSelect;
type WindowRow = typeof applicationWindow.$inferSelect;

function view(row: ApplicationRow, window: WindowRow | undefined, photoCutoffAt: Date | null) {
  return {
    applicationId: row.id,
    rollNo: row.rollNo,
    status: row.status,
    version: row.version,
    submittedAt: row.submittedAt?.toISOString() ?? null,
    fullName: row.fullName,
    dob: row.dob,
    mobileMasked: mask(`XXXXXX${row.mobileLast4}`),
    photoIdType: row.photoIdType,
    photoIdLast4: row.photoIdLast4,
    category: row.category,
    districtPrefs: row.districtPrefs,
    postPrefs: row.postPrefs,
    needsGroundFloor: row.needsGroundFloor,
    needsScribe: row.needsScribe,
    photoVersion: row.photoVersion,
    deadlines: {
      closesAt: window?.closesAt.toISOString() ?? null,
      correctionClosesAt: window?.correctionClosesAt.toISOString() ?? null,
      // Depends on the candidate's shift, known after allocation (D-08).
      photoCutoffAt: photoCutoffAt?.toISOString() ?? null,
    },
    feeStatus: row.feeStatus,
  };
}

function documentView(row: typeof applicationDocument.$inferSelect) {
  return {
    docType: row.docType,
    version: row.version,
    contentType: row.contentType,
    bytes: row.bytes,
    sha256: row.sha256.toString('hex'),
    reviewStatus: row.reviewStatus,
    reviewReason: row.reviewReason,
  };
}

// ------------------------------------------------------------------ App

export function buildApplication(deps: ApplicationDeps): Express {
  const { db, clock, examId } = deps;
  const authenticated = requireIdentity(deps.identitySecret, ['CANDIDATE']);

  const getWindow = async (tx: Tx = db) =>
    (await tx.select().from(applicationWindow).where(eq(applicationWindow.examId, examId)))[0];

  /** Before the initial deadline on the platform clock (FR-APP-004, FR-APP-008). */
  const requireOpen = async (tx: Tx, what: string) => {
    const window = await getWindow(tx);
    const now = clock.nowMs();
    if (!window || now < window.opensAt.getTime() || now >= window.closesAt.getTime()) {
      throw windowClosed(what);
    }
    return window;
  };

  /**
   * The photo cutoff (D-08): `photo_cutoff_hours` before the candidate's shift starts. `at` is null for a candidate
   * without a seat (no cutoff yet); a seated candidate whose shift time has not been projected yet is `known: false`.
   */
  const photoCutoff = async (
    tx: Tx,
    candidateId: string,
    window: WindowRow | undefined,
  ): Promise<{ at: Date | null; known: boolean }> => {
    const [seat] = await tx
      .select({ startsAt: shiftStart.startsAt })
      .from(candidateSeat)
      .leftJoin(shiftStart, eq(shiftStart.centreShiftId, candidateSeat.centreShiftId))
      .where(
        and(
          eq(candidateSeat.candidateId, candidateId),
          eq(candidateSeat.examId, examId),
          eq(candidateSeat.active, true),
        ),
      );
    if (!seat) return { at: null, known: true }; // no seat: no shift, so no cutoff yet
    // Seated, but the shift's start time has not arrived (projection lag): the cutoff cannot be checked.
    if (!seat.startsAt || !window) return { at: null, known: false };
    return {
      at: new Date(seat.startsAt.getTime() - window.photoCutoffHours * 3_600_000),
      known: true,
    };
  };

  /** Refuses a photo change at or after the cutoff, on the platform clock at commit time (FR-APP-008). */
  const requireBeforeCutoff = async (
    tx: Tx,
    candidateId: string,
    window: WindowRow | undefined,
  ) => {
    const cutoff = await photoCutoff(tx, candidateId, window);
    // Never treat "not known yet" as "no cutoff": that would allow a change up to and during the exam.
    if (!cutoff.known) {
      throw new HttpError(
        503,
        'CUTOFF_UNKNOWN',
        'Your exam shift time is not available yet; try again in a few minutes',
      );
    }
    if (cutoff.at && clock.nowMs() >= cutoff.at.getTime()) throw cutoffPassed(cutoff.at);
    return cutoff.at;
  };

  const ownApplication = (tx: Tx, candidateId: string) =>
    tx
      .select()
      .from(application)
      .where(and(eq(application.examId, examId), eq(application.candidateId, candidateId)));

  /** The application id for this candidate and exam, created on first use. */
  const applicationIdFor = async (tx: Tx, candidateId: string): Promise<string> => {
    await tx
      .insert(candidateApplication)
      .values({ examId, candidateId, applicationId: randomUUID(), createdAt: clock.now() })
      .onConflictDoNothing();
    const [row] = await tx
      .select({ id: candidateApplication.applicationId })
      .from(candidateApplication)
      .where(
        and(
          eq(candidateApplication.examId, examId),
          eq(candidateApplication.candidateId, candidateId),
        ),
      );
    return row!.id;
  };

  /**
   * Checks what the browser uploaded (to `incoming/{uploadId}`) against its slot: present, same size and SHA-256,
   * and really of its type. Only then does this service write those exact bytes to the final key, so the final
   * object is never written by a browser and cannot change after it was verified.
   */
  const verify = async (tx: Tx, slot: typeof upload.$inferSelect): Promise<void> => {
    if (slot.verifiedAt) return;
    const bytes = await deps.store.read(incomingKey(slot.id), slot.bytes);
    const reason = !bytes
      ? 'the file has not been uploaded'
      : bytes.length !== slot.bytes
        ? 'the file size does not match'
        : !createHash('sha256').update(bytes).digest().equals(slot.sha256)
          ? 'the file checksum does not match'
          : sniffContentType(bytes) !== slot.contentType
            ? `the file is not a valid ${slot.contentType}`
            : undefined;
    if (reason || !bytes) {
      throw unprocessable('UPLOAD_NOT_VERIFIED', `Upload ${slot.id}: ${reason}`, [
        { uploadId: slot.id, reason },
      ]);
    }
    await deps.store.put(slot.objectKey, bytes, slot.contentType);
    await tx.update(upload).set({ verifiedAt: clock.now() }).where(eq(upload.id, slot.id));
  };

  const slotFor = async (tx: Tx, applicationId: string, uploadId: string, purpose: string) => {
    const [slot] = await tx
      .select()
      .from(upload)
      .where(and(eq(upload.id, uploadId), eq(upload.applicationId, applicationId)));
    if (!slot || slot.purpose !== purpose) {
      throw unprocessable(
        'UPLOAD_NOT_FOUND',
        `No ${purpose.toLowerCase()} upload ${uploadId} for this application`,
      );
    }
    return slot;
  };

  return createHttpApp(
    { logger: deps.logger, ...(deps.health ? { health: deps.health } : {}) },
    (app) => {
      // ------------------------------------------------------------ My application
      app.get('/me/application', authenticated, async (req, res) => {
        const candidateId = candidateOf(req);
        const [row] = await ownApplication(db, candidateId);
        if (!row) throw notFound();
        const window = await getWindow();
        res.json(view(row, window, (await photoCutoff(db, candidateId, window)).at));
      });

      app.post('/me/application', authenticated, ...jsonBody, async (req, res) => {
        const candidateId = candidateOf(req);
        const key = requireIdempotencyKey(req.get('idempotency-key'));
        const input = applicationInput.parse(req.body);
        const result = await db.transaction((tx) =>
          idempotent(
            tx,
            { scope: `candidate:${candidateId}`, key, request: req.body, clock },
            async () => {
              const window = await requireOpen(tx, 'The application window');
              const applicationId = await applicationIdFor(tx, candidateId);
              // Lock this candidate's reservation so two different submissions cannot race.
              await tx.execute(
                sql`SELECT 1 FROM candidate_application WHERE application_id = ${applicationId} FOR UPDATE`,
              );
              const [existing] = await tx
                .select({ id: application.id })
                .from(application)
                .where(eq(application.id, applicationId));
              if (existing)
                throw new HttpError(
                  409,
                  'ALREADY_SUBMITTED',
                  'You have already submitted an application',
                );

              const photo = await slotFor(tx, applicationId, input.photoUploadId, 'PHOTO');
              const signature = await slotFor(
                tx,
                applicationId,
                input.signatureUploadId,
                'SIGNATURE',
              );
              await verify(tx, photo);
              await verify(tx, signature);

              // Every document required for what the candidate declared (FR-DOC-002).
              const types = await tx
                .select()
                .from(documentType)
                .where(eq(documentType.examId, examId));
              const needed = types.filter(
                (t) =>
                  t.requiredWhen === 'ALWAYS' ||
                  (t.requiredWhen === 'CATEGORY_CLAIM' && input.category !== 'GEN') ||
                  (t.requiredWhen === 'ACCESSIBILITY' &&
                    (input.needsGroundFloor || input.needsScribe)),
              );
              const attached = new Set(
                (
                  await tx
                    .select({ docType: applicationDocument.docType })
                    .from(applicationDocument)
                    .where(eq(applicationDocument.applicationId, applicationId))
                ).map((d) => d.docType),
              );
              const missing = needed.filter((t) => !attached.has(t.code)).map((t) => t.code);
              if (missing.length > 0) {
                throw unprocessable(
                  'DOCUMENTS_MISSING',
                  `Upload these documents first: ${missing.join(', ')}`,
                  missing.map((docType) => ({ docType })),
                );
              }

              const now = clock.now();
              const seq = await tx.execute<{ n: string }>(sql`SELECT nextval('roll_no_seq') AS n`);
              const rollNo = `R${String(seq.rows[0]!.n).padStart(8, '0')}`;
              const [row] = await tx
                .insert(application)
                .values({
                  id: applicationId,
                  examId,
                  candidateId,
                  rollNo,
                  status: 'SUBMITTED',
                  submittedAt: now,
                  fullName: input.fullName,
                  dob: input.dob,
                  gender: input.gender,
                  guardianName: input.guardianName,
                  mobileEnc: deps.mobileCipher.encrypt(input.mobile),
                  mobileHash: deps.mobileCipher.lookupHash(input.mobile),
                  mobileLast4: input.mobile.slice(-4),
                  whatsappCapable: input.whatsappCapable,
                  photoIdType: input.photoIdType,
                  photoIdEnc: deps.idCipher.encrypt(input.photoIdNumber),
                  photoIdLast4: input.photoIdNumber.slice(-4),
                  category: input.category,
                  feeWaiverClaimed: input.feeWaiverClaimed,
                  districtPrefs: input.districtPrefs,
                  postPrefs: input.postPrefs,
                  needsGroundFloor: input.needsGroundFloor,
                  needsScribe: input.needsScribe,
                  photoVersion: 1,
                  photoKey: photo.objectKey,
                  signatureKey: signature.objectKey,
                })
                .returning();
              await tx.insert(photoVersion).values({
                applicationId,
                version: 1,
                objectKey: photo.objectKey,
                sha256: photo.sha256,
                uploadedAt: now,
              });
              await deps.outbox.add(tx, {
                type: APPLICATION_SUBMITTED,
                schemaVersion: '1.0',
                aggregate: { type: 'Application', id: applicationId, version: 1 },
                payload: {
                  applicationId,
                  candidateId,
                  examId,
                  rollNo,
                  submittedAt: now.toISOString(),
                  fullName: input.fullName,
                  dob: input.dob,
                  gender: input.gender,
                  guardianName: input.guardianName,
                  mobileEnc: row!.mobileEnc.toString('base64'),
                  whatsappCapable: input.whatsappCapable,
                  photoIdType: input.photoIdType,
                  photoIdLast4: row!.photoIdLast4,
                  category: input.category,
                  feeWaiverClaimed: input.feeWaiverClaimed,
                  districtPrefs: input.districtPrefs,
                  postPrefs: input.postPrefs,
                  needsGroundFloor: input.needsGroundFloor,
                  needsScribe: input.needsScribe,
                  photoKey: photo.objectKey,
                  photoVersion: 1,
                  signatureKey: signature.objectKey,
                },
              });
              deps.logger.info({ applicationId }, 'application submitted');
              return {
                statusCode: 201,
                body: view(row!, window, (await photoCutoff(tx, candidateId, window)).at),
              };
            },
          ),
        );
        deps.onCommitted?.();
        res.status(result.statusCode).json(result.body);
      });

      // ------------------------------------------------------------ Photo change (Section 5.2, D-08)
      app.put('/me/application/photo', authenticated, ...jsonBody, async (req, res) => {
        const candidateId = candidateOf(req);
        const { userId } = req.identity as Identity;
        const key = requireIdempotencyKey(req.get('idempotency-key'));
        const input = photoInput.parse(req.body);
        const result = await db.transaction((tx) =>
          idempotent(
            tx,
            { scope: `photo:${candidateId}`, key, request: req.body, clock },
            async () => {
              // The row lock orders two quick changes: each gets its own version, the last one wins.
              const [row] = await ownApplication(tx, candidateId).for('update');
              if (!row) throw notFound();
              if (row.status !== 'SUBMITTED') {
                throw new HttpError(409, 'NOT_SUBMITTED', 'Submit your application first');
              }
              const window = await getWindow(tx);
              const cutoff = await requireBeforeCutoff(tx, candidateId, window);
              const slot = await slotFor(tx, row.id, input.uploadId, 'PHOTO');
              await verify(tx, slot);
              const [seat] = await tx
                .select({ active: candidateSeat.active })
                .from(candidateSeat)
                .where(eq(candidateSeat.candidateId, candidateId));
              const [current] = await tx
                .select({ sha256: photoVersion.sha256 })
                .from(photoVersion)
                .where(
                  and(
                    eq(photoVersion.applicationId, row.id),
                    eq(photoVersion.version, row.photoVersion),
                  ),
                );
              const body = (photoVersionNow: number, changed: boolean) => ({
                photoVersion: photoVersionNow,
                changed,
                // Cards are made only for seated candidates; a seated one's card is redrawn on the priority queue.
                cardReissue: changed && seat?.active ? 'QUEUED_PRIORITY' : 'NONE',
                photoCutoffAt: cutoff?.toISOString() ?? null,
              });
              // The photo already in use: nothing changes, no event (FR-DOC-005).
              if (current?.sha256.equals(slot.sha256)) {
                return { statusCode: 200, body: body(row.photoVersion, false) };
              }
              const version = row.photoVersion + 1;
              const now = clock.now();
              await tx.insert(photoVersion).values({
                applicationId: row.id,
                version,
                objectKey: slot.objectKey,
                sha256: slot.sha256,
                uploadedAt: now,
                previousKey: row.photoKey,
                changedBy: userId,
              });
              await tx
                .update(application)
                .set({ photoVersion: version, photoKey: slot.objectKey })
                .where(eq(application.id, row.id));
              // Its own aggregate: photo versions never collide with the application's own versions.
              await deps.outbox.add(tx, {
                type: CANDIDATE_PHOTO_CHANGED,
                schemaVersion: '1.0',
                aggregate: { type: 'CandidatePhoto', id: row.id, version },
                payload: {
                  applicationId: row.id,
                  candidateId,
                  examId,
                  photoKey: slot.objectKey,
                  photoVersion: version,
                },
              });
              deps.logger.info(
                {
                  userId,
                  action: 'application.photo',
                  applicationId: row.id,
                  before: row.photoKey,
                  after: slot.objectKey,
                  photoVersion: version,
                },
                'audit',
              );
              return { statusCode: 200, body: body(version, true) };
            },
          ),
        );
        deps.onCommitted?.();
        res.status(result.statusCode).json(result.body);
      });

      // ------------------------------------------------------------ Uploads
      app.post('/me/uploads', authenticated, ...jsonBody, async (req, res) => {
        const candidateId = candidateOf(req);
        const input = uploadInput.parse(req.body);
        const docType = input.docType ?? '';
        const sha256 = Buffer.from(input.sha256, 'hex');
        const slot = await db.transaction(async (tx) => {
          // A submitted application's photo may change until the photo cutoff, after the window too (D-08).
          const [submitted] =
            input.purpose === 'PHOTO' ? await ownApplication(tx, candidateId) : [];
          if (submitted?.status === 'SUBMITTED') {
            await requireBeforeCutoff(tx, candidateId, await getWindow(tx));
          } else {
            await requireOpen(tx, 'Uploading');
          }
          if (input.purpose === 'DOCUMENT') {
            const [type] = await tx
              .select()
              .from(documentType)
              .where(and(eq(documentType.examId, examId), eq(documentType.code, docType)));
            if (!type)
              throw unprocessable(
                'UNKNOWN_DOCUMENT_TYPE',
                `No document type ${docType} for this exam`,
              );
            if (input.bytes > type.maxBytes) {
              throw unprocessable(
                'FILE_TOO_LARGE',
                `${docType} files are at most ${type.maxBytes} bytes`,
              );
            }
          }
          const applicationId = await applicationIdFor(tx, candidateId);
          await tx.execute(
            sql`SELECT 1 FROM candidate_application WHERE application_id = ${applicationId} FOR UPDATE`,
          );
          const scope = and(
            eq(upload.applicationId, applicationId),
            eq(upload.purpose, input.purpose),
            eq(upload.docType, docType),
          );
          // The same file again returns the same slot (FR-DOC-005).
          const [same] = await tx
            .select()
            .from(upload)
            .where(and(scope, eq(upload.sha256, sha256)));
          if (same) return same;
          const [{ next }] = (
            await tx.execute<{ next: number }>(
              sql`SELECT coalesce(max(version), 0) + 1 AS next FROM upload
                  WHERE application_id = ${applicationId} AND purpose = ${input.purpose} AND doc_type = ${docType}`,
            )
          ).rows as [{ next: number }];
          const version = Number(next);
          const [created] = await tx
            .insert(upload)
            .values({
              id: randomUUID(),
              applicationId,
              purpose: input.purpose,
              docType,
              version,
              objectKey: objectKey(
                applicationId,
                input.purpose,
                docType,
                version,
                input.contentType,
              ),
              contentType: input.contentType,
              bytes: input.bytes,
              sha256,
              createdAt: clock.now(),
              expiresAt: new Date(clock.nowMs() + UPLOAD_TTL_SECONDS * 1000),
            })
            .returning();
          return created!;
        });
        // A verified file is final: no upload URL is ever issued for it again.
        if (slot.verifiedAt) {
          res.status(201).json({
            uploadId: slot.id,
            url: null,
            expiresAt: null,
            alreadyUploaded: true,
          });
          return;
        }
        // The browser writes only to the slot's incoming key; the final key is written by verify().
        const url = await deps.store.presignPut(
          incomingKey(slot.id),
          slot.contentType,
          slot.bytes,
          UPLOAD_TTL_SECONDS,
        );
        res.status(201).json({
          uploadId: slot.id,
          url,
          expiresAt: new Date(clock.nowMs() + UPLOAD_TTL_SECONDS * 1000).toISOString(),
          alreadyUploaded: false,
        });
      });

      // ------------------------------------------------------------ Documents
      app.get('/me/documents', authenticated, async (req, res) => {
        const candidateId = candidateOf(req);
        const rows = await db
          .select({ doc: applicationDocument })
          .from(applicationDocument)
          .innerJoin(
            candidateApplication,
            eq(candidateApplication.applicationId, applicationDocument.applicationId),
          )
          .where(
            and(
              eq(candidateApplication.examId, examId),
              eq(candidateApplication.candidateId, candidateId),
            ),
          )
          .orderBy(asc(applicationDocument.docType), asc(applicationDocument.version));
        res.json(rows.map((r) => documentView(r.doc)));
      });

      app.post('/me/documents', authenticated, ...jsonBody, async (req, res) => {
        const candidateId = candidateOf(req);
        const input = attachInput.parse(req.body);
        const result = await db.transaction(async (tx) => {
          await requireOpen(tx, 'Changing documents');
          const applicationId = await applicationIdFor(tx, candidateId);
          const slot = await slotFor(tx, applicationId, input.uploadId, 'DOCUMENT');
          if (slot.docType !== input.docType) {
            throw unprocessable(
              'UPLOAD_NOT_FOUND',
              `Upload ${slot.id} is for ${slot.docType}, not ${input.docType}`,
            );
          }
          const [same] = await tx
            .select()
            .from(applicationDocument)
            .where(
              and(
                eq(applicationDocument.applicationId, applicationId),
                eq(applicationDocument.docType, input.docType),
                eq(applicationDocument.sha256, slot.sha256),
              ),
            );
          if (same) return { statusCode: 200, row: same };
          await verify(tx, slot);
          const [row] = await tx
            .insert(applicationDocument)
            .values({
              applicationId,
              docType: input.docType,
              version: slot.version,
              objectKey: slot.objectKey,
              sha256: slot.sha256,
              contentType: slot.contentType,
              bytes: slot.bytes,
              uploadedAt: clock.now(),
            })
            .returning();
          return { statusCode: 201, row: row! };
        });
        res.status(result.statusCode).json(documentView(result.row));
      });
    },
  );
}

// ------------------------------------------------------------------ Events from payment

const feeEvent = z.object({ sourceId: z.string(), kind: z.string().optional() });

/** FeePaid / FeeWaived for an exam fee → the application's fee status (shown to the candidate). */
export const applyFeeStatus =
  (status: 'PAID' | 'WAIVED'): Handler =>
  async (envelope, { tx }) => {
    const { sourceId, kind } = feeEvent.parse(envelope.payload);
    if (kind !== undefined && kind !== 'EXAM_FEE') return;
    await tx.update(application).set({ feeStatus: status }).where(eq(application.id, sourceId));
  };
