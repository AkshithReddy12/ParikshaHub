import { createHash } from 'node:crypto';
import type { Clock, Database } from '@ph/platform';
import {
  NonRetryableError,
  type Handler,
  type NewEvent,
  type Outbox,
  type Tx,
} from '@ph/platform/events';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import type { Logger } from 'pino';
import { z } from 'zod';
import {
  CardInputError,
  cardObjectKey,
  maskedName,
  qrText,
  qrToken,
  qrTokenHash,
  renderCard,
} from './render.js';
import type { Printable, Venue, tables } from './schema.js';
import type { CardStore } from './storage.js';

/** Card queues (events.md §3): reissues on `cards.priority`, the bulk release on `cards.bulk`. */
export const QUEUES = { bulk: 'cards.bulk', priority: 'cards.priority' } as const;

export type AdmitCardDatabase = Database<typeof tables>;

/** One GenerateCard per send of a (candidate, card version) job: `send` is 1 at release, then 2, 3… per resend. */
export const generateJob = (
  candidateId: string,
  cardVersion: number,
  send = 1,
): NewEvent<{ candidateId: string; cardVersion: number }> => ({
  type: 'GenerateCard',
  schemaVersion: '1.0',
  aggregate: { type: 'CardJob', id: `${candidateId}:v${cardVersion}`, version: send },
  payload: { candidateId, cardVersion },
});

export interface ReleaseDeps {
  readonly database: AdmitCardDatabase;
  readonly clock: Clock;
  readonly outbox: Outbox;
  /** Signs the QR tokens (render.ts `qrToken`). */
  readonly qrSecret: string;
  /** The bulk queue's name; tests use their own. */
  readonly bulkQueue?: string;
  /** The priority queue's name; tests use their own. */
  readonly priorityQueue?: string;
  /** Called inside each batch's transaction, before it commits (tests hold a batch here to race it). */
  readonly beforeBatchCommit?: () => Promise<void>;
}

const RELEASE_BATCH = 5_000;

/** Runs `fn` in one transaction on a pool client; `outboxTx` writes outbox rows in the same transaction. */
async function inTransaction<T>(
  database: AdmitCardDatabase,
  fn: (client: pg.PoolClient, outboxTx: Tx) => Promise<T>,
): Promise<T> {
  const client = await database.pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client, drizzle({ client }));
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Creates the card of every seated candidate of the exam who has no current card (status QUEUED, version 1 or the
 * next) and queues one GenerateCard job per card on `cards.bulk`, in batches that each commit with their jobs. Calling
 * it again only fills gaps: candidates seated since, or whose venue arrived since. Returns the number of cards queued.
 */
export async function releaseCards(
  deps: ReleaseDeps,
  examId: string,
  releasedBy?: string,
): Promise<number> {
  if (releasedBy) {
    await deps.database.pool.query(
      `INSERT INTO card_release (exam_id, released_at, released_by) VALUES ($1, $2, $3)
       ON CONFLICT (exam_id) DO NOTHING`,
      [examId, deps.clock.now(), releasedBy],
    );
  }
  let cursor = '00000000-0000-0000-0000-000000000000';
  let queued = 0;
  for (;;) {
    const batch = await inTransaction(deps.database, async (client, outboxTx) => {
      // One release (or reconciler pass) per exam at a time, so two never create the same card.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`cards:${examId}`]);
      const { rows } = await client.query<{
        candidate_id: string;
        allocation_version: number;
        centre_shift_id: string;
        photo_version: number;
        candidate_version: number;
        version: number;
      }>(
        `SELECT c.candidate_id, s.allocation_version, s.centre_shift_id, c.photo_version,
                c.version AS candidate_version,
                coalesce((SELECT max(a.version) FROM admit_card a WHERE a.candidate_id = c.candidate_id), 0) + 1
                  AS version
           FROM card_candidate c
           JOIN card_seat s ON s.candidate_id = c.candidate_id AND s.active
           JOIN card_venue v ON v.centre_shift_id = s.centre_shift_id
          WHERE c.exam_id = $1 AND c.candidate_id > $2
            AND NOT EXISTS (SELECT 1 FROM admit_card a
                             WHERE a.candidate_id = c.candidate_id AND a.status NOT IN ('SUPERSEDED', 'WITHDRAWN'))
          ORDER BY c.candidate_id
          LIMIT ${RELEASE_BATCH}`,
        [examId, cursor],
      );
      if (rows.length === 0) return undefined;
      const ids = rows.map((r) => r.candidate_id);
      const versions = rows.map((r) => r.version);
      await client.query(
        `INSERT INTO admit_card (candidate_id, version, exam_id, status, allocation_version, centre_shift_id,
                                 photo_version, candidate_version, qr_token_hash, queued_at)
         SELECT u.candidate_id, u.version, $1, 'QUEUED', u.allocation_version, u.centre_shift_id,
                u.photo_version, u.candidate_version, u.qr, $2
           FROM unnest($3::uuid[], $4::int[], $5::int[], $6::text[], $7::int[], $8::int[], $9::bytea[])
             AS u(candidate_id, version, allocation_version, centre_shift_id, photo_version, candidate_version, qr)`,
        [
          examId,
          deps.clock.now(),
          ids,
          versions,
          rows.map((r) => r.allocation_version),
          rows.map((r) => r.centre_shift_id),
          rows.map((r) => r.photo_version),
          rows.map((r) => r.candidate_version),
          rows.map((r) => qrTokenHash(qrToken(deps.qrSecret, r.candidate_id, r.version))),
        ],
      );
      // A first card is bulk work. A later version (a reissue whose new venue was not known yet) stays a reissue and
      // goes on the priority queue (FR-CARD-008).
      const priorities = rows.map((r) => (r.version > 1 ? 'PRIORITY' : 'BULK'));
      await client.query(
        `INSERT INTO card_job (candidate_id, card_version, priority, status)
         SELECT u.candidate_id, u.version, u.priority::job_priority, 'QUEUED'
           FROM unnest($1::uuid[], $2::int[], $3::text[]) AS u(candidate_id, version, priority)`,
        [ids, versions, priorities],
      );
      for (const [priority, queue] of [
        ['PRIORITY', deps.priorityQueue ?? QUEUES.priority],
        ['BULK', deps.bulkQueue ?? QUEUES.bulk],
      ] as const) {
        const jobs = rows.filter((_, i) => priorities[i] === priority);
        if (jobs.length === 0) continue;
        await deps.outbox.addJobs(
          outboxTx,
          queue,
          jobs.map((r) => generateJob(r.candidate_id, r.version)),
        );
      }
      await deps.beforeBatchCommit?.();
      return { last: ids.at(-1)!, count: ids.length };
    });
    if (!batch) return queued;
    queued += batch.count;
    cursor = batch.last;
  }
}

export interface ReconcileDeps extends ReleaseDeps {
  readonly logger: Logger;
  /** Messages waiting in `cards.bulk` and `cards.priority`; a job is only presumed lost when both are empty. */
  readonly queuedMessages: () => Promise<number>;
  /** A card QUEUED or GENERATING for longer than this, with nothing waiting in the queues, is resent. */
  readonly staleAfterMs?: number;
}

/**
 * The gap checker (FR-CARD-005): for every released exam, queue cards for seated candidates who have none, and resend
 * the job of any card stuck QUEUED or GENERATING (its message dead-lettered, or lost) once the queues have drained.
 * Duplicates are harmless: a worker only finishes a card that is not READY yet.
 */
export async function reconcileCards(
  deps: ReconcileDeps,
): Promise<{ queued: number; resent: number }> {
  const exams = await deps.database.pool.query<{ exam_id: string }>(
    'SELECT exam_id FROM card_release ORDER BY exam_id',
  );
  let queued = 0;
  for (const { exam_id } of exams.rows) queued += await releaseCards(deps, exam_id);
  let resent = 0;
  if ((await deps.queuedMessages()) === 0) {
    const now = deps.clock.now();
    const cutoff = new Date(now.getTime() - (deps.staleAfterMs ?? 10 * 60_000));
    resent = await inTransaction(deps.database, async (client, outboxTx) => {
      const { rows } = await client.query<{ candidate_id: string; version: number }>(
        `UPDATE admit_card SET queued_at = $1
          WHERE status IN ('QUEUED', 'GENERATING') AND greatest(queued_at, coalesce(started_at, queued_at)) < $2
         RETURNING candidate_id, version`,
        [now, cutoff],
      );
      if (rows.length === 0) return 0;
      const sent = await client.query<{
        candidate_id: string;
        card_version: number;
        sends: number;
        priority: 'PRIORITY' | 'BULK';
      }>(
        `UPDATE card_job j SET sends = j.sends + 1
           FROM unnest($1::uuid[], $2::int[]) AS u(candidate_id, version)
          WHERE j.candidate_id = u.candidate_id AND j.card_version = u.version
         RETURNING j.candidate_id, j.card_version, j.sends, j.priority`,
        [rows.map((r) => r.candidate_id), rows.map((r) => r.version)],
      );
      // A reissue is resent on the priority queue, so it stays ahead of the bulk run (FR-CARD-008).
      for (const [priority, queue] of [
        ['PRIORITY', deps.priorityQueue ?? QUEUES.priority],
        ['BULK', deps.bulkQueue ?? QUEUES.bulk],
      ] as const) {
        const jobs = sent.rows.filter((r) => r.priority === priority);
        if (jobs.length === 0) continue;
        await deps.outbox.addJobs(
          outboxTx,
          queue,
          jobs.map((r) => generateJob(r.candidate_id, r.card_version, r.sends)),
        );
      }
      return rows.length;
    });
  }
  if (queued || resent) deps.logger.info({ queued, resent }, 'card gaps filled');
  return { queued, resent };
}

// ------------------------------------------------------------------ Reissue (Scenario 5)

export interface ReissueDeps {
  readonly clock: Clock;
  readonly outbox: Outbox;
  readonly qrSecret: string;
  /** The priority queue's name; tests use their own. */
  readonly priorityQueue?: string;
}

export type ReissueOutcome = 'NONE' | 'QUEUED_PRIORITY' | 'SUPERSEDED' | 'WITHDRAWN';

type LatestCard = {
  version: number;
  exam_id: string;
  status: string;
  allocation_version: number;
  centre_shift_id: string;
  photo_version: number;
  candidate_version: number;
  qr_token_hash: Buffer;
};

type Subject = {
  photo_version: number;
  candidate_version: number;
  active: boolean | null;
  allocation_version: number | null;
  centre_shift_id: string | null;
  venue_known: boolean;
};

/**
 * FR-CARD-006 / FR-CARD-007: called by the projections, in the same transaction, after a candidate's photo, seat or
 * printed data changed. If the candidate's current card no longer matches (another photo version, allocation version,
 * centre-shift or application version), it is superseded at once (withdrawn when the seat is gone), an
 * `AdmitCardInvalidated` tells the public QR check, and the next version is queued on the priority queue alone, so
 * only this candidate's card is drawn again, ahead of the bulk run (FR-CARD-008). A candidate whose card was withdrawn
 * and who is seated again gets a new card the same way.
 *
 * Nothing happens for a candidate who never had a card (the release, and the gap checker, make the first one) or whose
 * current card already matches: a duplicate or older event changes nothing. The exam's card lock (the one releaseCards
 * takes) is taken before any card is read, so a release batch and a reissue never both create the candidate's next
 * card, and a card a release batch commits from the older projection is seen (and superseded) here.
 */
export async function reissueCard(
  deps: ReissueDeps,
  tx: Tx,
  candidateId: string,
): Promise<ReissueOutcome> {
  // The exam comes from the projection, not from a card: the lock must be taken before looking for cards, or a release
  // batch committing a card meanwhile (printed from the older projection) would be missed and never reissued.
  const [candidate] = (
    await tx.execute<{ exam_id: string }>(
      sql`SELECT exam_id FROM card_candidate WHERE candidate_id = ${candidateId}`,
    )
  ).rows;
  if (!candidate) return 'NONE'; // no card can exist before the candidate is known
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`cards:${candidate.exam_id}`}))`);
  const [latest] = (
    await tx.execute<LatestCard>(sql`
      SELECT version, exam_id, status, allocation_version, centre_shift_id, photo_version, candidate_version,
             qr_token_hash
        FROM admit_card WHERE candidate_id = ${candidateId}
       ORDER BY version DESC LIMIT 1 FOR UPDATE`)
  ).rows;
  const [subject] = (
    await tx.execute<Subject>(sql`
      SELECT c.photo_version, c.version AS candidate_version, s.active, s.allocation_version, s.centre_shift_id,
             EXISTS (SELECT 1 FROM card_venue v WHERE v.centre_shift_id = s.centre_shift_id) AS venue_known
        FROM card_candidate c
        LEFT JOIN card_seat s ON s.candidate_id = c.candidate_id
       WHERE c.candidate_id = ${candidateId}`)
  ).rows;
  if (!latest || !subject) return 'NONE';
  const current = latest.status !== 'SUPERSEDED' && latest.status !== 'WITHDRAWN';
  const seated = subject.active === true && subject.centre_shift_id !== null;
  const now = deps.clock.now();

  const invalidate = async (status: 'SUPERSEDED' | 'WITHDRAWN', reason: string, by?: number) => {
    await tx.execute(sql`
      UPDATE admit_card SET status = ${status}, invalidated_at = ${now}, invalid_reason = ${reason}
       WHERE candidate_id = ${candidateId} AND version = ${latest.version}`);
    // Its job, if still open, will never finish: the worker skips a superseded card.
    await tx.execute(sql`
      UPDATE card_job SET status = 'CANCELLED', done_at = ${now}
       WHERE candidate_id = ${candidateId} AND card_version = ${latest.version} AND status = 'QUEUED'`);
    await deps.outbox.add(tx, {
      type: 'AdmitCardInvalidated',
      schemaVersion: '1.0',
      aggregate: { type: 'AdmitCard', id: candidateId, version: latest.version },
      payload: {
        candidateId,
        cardVersion: latest.version,
        qrTokenHash: latest.qr_token_hash.toString('hex'),
        reason: status,
        ...(by ? { supersededBy: by } : {}),
      },
    });
  };

  if (!seated) {
    if (!current) return 'NONE';
    await invalidate('WITHDRAWN', 'the seat was withdrawn');
    return 'WITHDRAWN';
  }
  if (
    current &&
    latest.allocation_version === subject.allocation_version &&
    latest.centre_shift_id === subject.centre_shift_id &&
    latest.photo_version === subject.photo_version &&
    latest.candidate_version === subject.candidate_version
  ) {
    return 'NONE';
  }
  const next = latest.version + 1;
  // A venue not projected yet: supersede now, and the gap checker queues the card once the venue arrives.
  const queue = subject.venue_known;
  if (current) {
    const changed = [
      latest.photo_version !== subject.photo_version && 'photo',
      (latest.allocation_version !== subject.allocation_version ||
        latest.centre_shift_id !== subject.centre_shift_id) &&
        'seat',
      latest.candidate_version !== subject.candidate_version && 'printed details',
    ].filter(Boolean);
    await invalidate('SUPERSEDED', `${changed.join(', ')} changed`, queue ? next : undefined);
  }
  if (!queue) return 'SUPERSEDED';
  await tx.execute(sql`
    INSERT INTO admit_card (candidate_id, version, exam_id, status, allocation_version, centre_shift_id,
                            photo_version, candidate_version, qr_token_hash, queued_at)
    VALUES (${candidateId}, ${next}, ${latest.exam_id}, 'QUEUED', ${subject.allocation_version},
            ${subject.centre_shift_id}, ${subject.photo_version}, ${subject.candidate_version},
            ${qrTokenHash(qrToken(deps.qrSecret, candidateId, next))}, ${now})`);
  await tx.execute(sql`
    INSERT INTO card_job (candidate_id, card_version, priority, status)
    VALUES (${candidateId}, ${next}, 'PRIORITY', 'QUEUED')`);
  await deps.outbox.addJob(
    tx,
    deps.priorityQueue ?? QUEUES.priority,
    generateJob(candidateId, next),
  );
  return 'QUEUED_PRIORITY';
}

// ------------------------------------------------------------------ card-worker

export interface WorkerDeps {
  readonly database: AdmitCardDatabase;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly outbox: Outbox;
  readonly store: CardStore;
  readonly qrSecret: string;
  /** Called after the PDF is stored and before READY commits (tests stop the worker here to prove no gap). */
  readonly onStored?: (candidateId: string, version: number) => void | Promise<void>;
}

const jobBody = z.object({ candidateId: z.uuid(), cardVersion: z.number().int().positive() });

/** The card-worker's handler for `cards.priority` and `cards.bulk`. */
export function cardJobs(deps: WorkerDeps): Handler {
  return async (envelope, { tx, attempt }) => {
    if (envelope.type !== 'GenerateCard') {
      throw new NonRetryableError(`card-worker does not handle ${envelope.type}`);
    }
    const parsed = jobBody.safeParse(envelope.payload);
    if (!parsed.success) throw new NonRetryableError(`bad GenerateCard: ${parsed.error.message}`);
    await generateCard(deps, parsed.data.candidateId, parsed.data.cardVersion, tx, {
      lastAttempt: attempt > CARD_RETRY_MS.length,
    });
  };
}

/** The card queues' retry ladder (events.md §3): 5 s, 30 s, 5 min, then the DLQ. */
export const CARD_RETRY_MS = [5_000, 30_000, 300_000];

/** Inputs that may still arrive (a projection lagging, an upload not yet visible): retried, FAILED only at the end. */
export class CardInputsPendingError extends Error {}

interface CardRow {
  exam_id: string;
  candidate_version: number;
  photo_version: number;
  centre_shift_id: string;
  application_id: string;
  roll_no: string;
  printable: Printable;
  needs_ground_floor: boolean;
  needs_scribe: boolean;
  photo_key: string;
  signature_key: string;
  centre_code: string;
  shift_id: string;
  venue: Venue;
}

/**
 * GenerateCard (FR-CARD-005): mark the card GENERATING, draw it, write the PDF to its deterministic key, then mark it
 * READY in the job's transaction, which commits before the message is acknowledged. A worker killed at any point leaves
 * either no READY row (the redelivered job redraws and overwrites the same key) or a READY row with its object, never a
 * gap. A card already READY, FAILED, superseded or unknown is skipped, so a duplicate job finishes nothing twice.
 */
export async function generateCard(
  deps: WorkerDeps,
  candidateId: string,
  version: number,
  tx: Tx,
  options: { readonly lastAttempt?: boolean } = {},
): Promise<void> {
  const { pool } = deps.database;
  // Missing inputs: throw so the retry ladder tries again; on the last delivery give up with FAILED (job closed).
  const pending = (reason: string) => {
    if (options.lastAttempt) return fail(deps, candidateId, version, reason);
    throw new CardInputsPendingError(reason);
  };
  // The claim (and fail()) commit on their own, outside the job's transaction, on purpose: GENERATING must be visible
  // while the PDF is drawn. A crash after the claim leaves GENERATING, which the redelivery (or the gap checker) takes.
  // S3 errors other than a missing object throw from the store and are retried the same way.
  const started = performance.now();
  const claimed = await pool.query<{ centre_shift_id: string }>(
    `UPDATE admit_card SET status = 'GENERATING', attempts = attempts + 1, started_at = $3
      WHERE candidate_id = $1 AND version = $2 AND status IN ('QUEUED', 'GENERATING')
      RETURNING centre_shift_id`,
    [candidateId, version, deps.clock.now()],
  );
  if (!claimed.rows[0]) {
    deps.logger.debug({ candidateId, version }, 'card not pending; job skipped');
    return;
  }
  const { rows } = await pool.query<CardRow>(
    `SELECT a.exam_id, a.centre_shift_id, c.version AS candidate_version, c.photo_version, c.application_id, c.roll_no, c.printable, c.needs_ground_floor,
            c.needs_scribe, c.photo_key, c.signature_key, v.centre_code, v.shift_id, v.venue
       FROM admit_card a
       JOIN card_candidate c ON c.candidate_id = a.candidate_id
       JOIN card_venue v ON v.centre_shift_id = a.centre_shift_id
      WHERE a.candidate_id = $1 AND a.version = $2`,
    [candidateId, version],
  );
  const card = rows[0];
  if (!card) return pending('the candidate or venue is not known yet');
  const [photo, signature] = await Promise.all([
    deps.store.readUpload(card.photo_key),
    deps.store.readUpload(card.signature_key),
  ]);
  if (!photo || !signature) {
    return pending('the photo or signature object is missing');
  }
  const token = qrToken(deps.qrSecret, candidateId, version);
  let pdf: Buffer;
  try {
    pdf = await renderCard({
      candidateId,
      version,
      examId: card.exam_id,
      rollNo: card.roll_no,
      applicationId: card.application_id,
      printable: card.printable,
      needsGroundFloor: card.needs_ground_floor,
      needsScribe: card.needs_scribe,
      centreCode: card.centre_code,
      shiftId: card.shift_id,
      venue: card.venue,
      qrText: qrText(token),
      photo,
      signature,
    });
  } catch (err) {
    if (err instanceof CardInputError) return fail(deps, candidateId, version, err.message);
    throw err;
  }
  const rendered = performance.now();
  const objectKey = cardObjectKey(candidateId, version);
  await deps.store.putCard(objectKey, pdf);
  const stored = performance.now();
  await deps.onStored?.(candidateId, version);

  const sha256 = createSha256(pdf);
  const ready = await tx.execute<{ candidate_id: string }>(sql`
    UPDATE admit_card SET status = 'READY', object_key = ${objectKey}, sha256 = ${sha256},
                          generated_at = ${deps.clock.now()}, error = NULL,
                          candidate_version = ${card.candidate_version}, photo_version = ${card.photo_version}
     WHERE candidate_id = ${candidateId} AND version = ${version} AND status = 'GENERATING'
    RETURNING candidate_id`);
  if (ready.rows.length === 0) return; // finished by a duplicate delivery meanwhile
  await tx.execute(sql`
    UPDATE card_job SET status = 'DONE', done_at = ${deps.clock.now()}
     WHERE candidate_id = ${candidateId} AND card_version = ${version}`);
  await deps.outbox.add(tx, {
    type: 'AdmitCardReady',
    schemaVersion: '1.0',
    aggregate: { type: 'AdmitCard', id: candidateId, version },
    payload: {
      candidateId,
      cardVersion: version,
      objectKey,
      qrTokenHash: qrTokenHash(token).toString('hex'),
      maskedName: maskedName(card.printable.fullName),
      centreShiftId: card.centre_shift_id,
      centreName: card.venue.name,
      shiftId: card.shift_id,
    },
  });
  deps.logger.debug(
    {
      candidateId,
      version,
      bytes: pdf.length,
      renderMs: Math.round(rendered - started),
      storeMs: Math.round(stored - rendered),
    },
    'card ready',
  );
}

/** A card whose inputs cannot make a card: FAILED with the reason, and its job closed FAILED (retrying will not help). */
async function fail(
  deps: WorkerDeps,
  candidateId: string,
  version: number,
  error: string,
): Promise<void> {
  deps.logger.warn({ candidateId, version, error }, 'card failed');
  await deps.database.pool.query(
    `WITH failed AS (
       UPDATE admit_card SET status = 'FAILED', error = $3
        WHERE candidate_id = $1 AND version = $2 AND status = 'GENERATING'
       RETURNING candidate_id, version)
     UPDATE card_job j SET status = 'FAILED', done_at = $4
       FROM failed f WHERE j.candidate_id = f.candidate_id AND j.card_version = f.version`,
    [candidateId, version, error, deps.clock.now()],
  );
}

const createSha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest();
