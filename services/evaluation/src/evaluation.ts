import { randomUUID } from 'node:crypto';
import { HttpError, type Clock, type Database } from '@ph/platform';
import {
  NonRetryableError,
  type Handler,
  type NewEvent,
  type Outbox,
  type Tx,
} from '@ph/platform/events';
import { and, asc, desc, eq, gte, inArray, isNull, lte, max, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import { NORMALISATION_RULE_VERSION, normalise, resultHash } from './normalise.js';
import {
  evalCandidate,
  evalSheet,
  keyQuestion,
  keyVersion,
  mark,
  normalisationVersion,
  normalisedMark,
  saga,
  scoringChunk,
  scoringRun,
  type SagaOutcome,
  type tables,
} from './schema.js';
import {
  QUESTIONS,
  SCORING_RULE_VERSION,
  changedQuestions,
  keyHash,
  quartersToMarks,
  scoreSheet,
  type KeyQuestion,
} from './scoring.js';

export type EvaluationDatabase = Database<typeof tables>;

/** The scoring queue (events.md §3): ScoreChunk and Normalise jobs. */
export const SCORING_QUEUE = 'scoring.chunks';
/** Its retry ladder: 10 s, 1 min, 5 min, then `scoring.chunks.dlq`. */
export const SCORING_RETRY_MS = [10_000, 60_000, 300_000];
/** Sheets per chunk (events.md §3). */
export const CHUNK_SIZE = 1_000;

export interface EvaluationDeps {
  readonly clock: Clock;
  readonly logger: Logger;
  readonly outbox: Outbox;
  /** The queue ScoreChunk and Normalise jobs go to (tests use their own). */
  readonly scoringQueue?: string;
  readonly chunkSize?: number;
  /** Tests: called after a chunk's marks are written, before anything commits. */
  readonly onChunkScored?: (runId: string, chunkNo: number) => Promise<void> | void;
}

const queueOf = (deps: EvaluationDeps) => deps.scoringQueue ?? SCORING_QUEUE;

/**
 * Lock order (no transaction takes them the other way round, so they cannot deadlock):
 * - publishing keys and projecting a sheet: the shift lock(s) first, in shift order; they lock no existing run.
 * - a chunk: its chunk row, then its run row, then (closing the run) the shift lock, then the saga row.
 * - Normalise: the saga row, then the exam's normalisation lock.
 *
 * One shift at a time: publishing a key (which fixes the run's chunks), scoring an arriving sheet against the current
 * key, and closing a run (which sweeps up any sheet the chunks missed) never interleave for the same shift, so no
 * sheet can fall between a run's chunks and the arrival path.
 */
const lockShift = (tx: Tx, examId: string, shiftId: string) =>
  tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`eval:${examId}:${shiftId}`}))`);

export async function loadKey(tx: Tx, keyVersionId: string): Promise<KeyQuestion[]> {
  const rows = await tx
    .select()
    .from(keyQuestion)
    .where(eq(keyQuestion.keyVersionId, keyVersionId))
    .orderBy(asc(keyQuestion.qNo));
  if (rows.length !== QUESTIONS)
    throw new Error(`key ${keyVersionId} has ${rows.length} questions`);
  return rows.map((r) => ({ accepted: r.accepted, dropped: r.dropped }));
}

/** The latest key version of a shift: the one its sheets are scored against now. */
async function currentKey(tx: Tx, examId: string, shiftId: string) {
  const [row] = await tx
    .select()
    .from(keyVersion)
    .where(and(eq(keyVersion.examId, examId), eq(keyVersion.shiftId, shiftId)))
    .orderBy(desc(keyVersion.number))
    .limit(1);
  return row;
}

type Sheet = typeof evalSheet.$inferSelect;
type Run = typeof scoringRun.$inferSelect;

/** Writes marks for sheets that have none for this run's key, with one SheetScored each. Returns how many. */
async function scoreSheets(
  tx: Tx,
  deps: EvaluationDeps,
  run: Run,
  key: readonly KeyQuestion[],
  sheets: readonly Sheet[],
): Promise<number> {
  if (sheets.length === 0) return 0;
  const now = deps.clock.now();
  const rows = sheets.map((s) => {
    const score = scoreSheet(s.responses, key);
    return {
      id: randomUUID(),
      sheetId: s.sheetId,
      sheetSha256: s.sha256,
      keyVersionId: run.keyVersionId,
      scoringRuleVersion: SCORING_RULE_VERSION,
      runId: run.id,
      ...score,
      scoredAt: now,
    };
  });
  const byId = new Map<string, (typeof rows)[number]>(rows.map((r) => [r.id, r]));
  const sheetsById = new Map(sheets.map((s) => [s.sheetId, s]));
  let written = 0;
  for (let i = 0; i < rows.length; i += 500) {
    // FR-SCORE-003: a sheet scored for this key already (a redelivery, the arrival path) is skipped.
    const inserted = await tx
      .insert(mark)
      .values(rows.slice(i, i + 500))
      .onConflictDoNothing()
      .returning({ id: mark.id });
    written += inserted.length;
    await deps.outbox.addMany(
      tx,
      inserted.map(({ id }): NewEvent<unknown> => {
        const m = byId.get(id)!;
        const s = sheetsById.get(m.sheetId)!;
        return {
          type: 'SheetScored',
          schemaVersion: '1.0',
          aggregate: { type: 'Mark', id, version: 1 },
          payload: {
            markId: id,
            sheetId: m.sheetId,
            sheetSha256: m.sheetSha256.toString('hex'),
            examId: run.examId,
            shiftId: run.shiftId,
            rollNo: s.rollNo,
            keyVersionId: run.keyVersionId,
            scoringRuleVersion: SCORING_RULE_VERSION,
            raw: quartersToMarks(m.rawQuarters),
            correct: m.correct,
            wrong: m.wrong,
            blank: m.blank,
            droppedAwarded: m.droppedAwarded,
          },
        };
      }),
    );
  }
  return written;
}

// ---------------------------------------------------------------- publishing keys

const option = z.enum(['A', 'B', 'C', 'D']);
const part = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'letters, digits, - and _ only');
export const publishBody = z
  .object({
    examId: part,
    status: z.enum(['PROVISIONAL', 'REVISED', 'FINAL']),
    reason: z.string().trim().min(3).max(500),
    shifts: z
      .array(
        z.object({
          shiftId: part,
          questions: z
            .array(
              z.object({
                qNo: z.number().int().min(1).max(QUESTIONS),
                accepted: z.array(option).max(4).default([]),
                dropped: z.boolean().default(false),
              }),
            )
            .length(QUESTIONS),
        }),
      )
      .min(1)
      .max(20),
  })
  .superRefine((b, ctx) => {
    const shifts = new Set<string>();
    b.shifts.forEach((s, i) => {
      if (shifts.has(s.shiftId)) {
        ctx.addIssue({ code: 'custom', path: ['shifts', i, 'shiftId'], message: 'listed twice' });
      }
      shifts.add(s.shiftId);
      const seen = new Set<number>();
      s.questions.forEach((q, j) => {
        const path = ['shifts', i, 'questions', j];
        if (seen.has(q.qNo))
          ctx.addIssue({ code: 'custom', path, message: 'question listed twice' });
        seen.add(q.qNo);
        if (q.dropped !== (q.accepted.length === 0)) {
          ctx.addIssue({
            code: 'custom',
            path,
            message: 'a question is either dropped or has accepted options',
          });
        }
        if (new Set(q.accepted).size !== q.accepted.length) {
          ctx.addIssue({ code: 'custom', path, message: 'an option is listed twice' });
        }
      });
    });
  });
export type PublishBody = z.output<typeof publishBody>;

export interface PublishedVersion {
  readonly keyVersionId: string;
  readonly shiftId: string;
  readonly number: number;
  readonly status: string;
  readonly runId: string;
  readonly chunks: number;
  /** Null for a shift's first key. */
  readonly changedQuestions: number[] | null;
}

/**
 * Publishes a key version for every shift named, in the caller's transaction (FR-KEY-004 to 006): all of them or none.
 * Each version starts a scoring run of its shift, cut into chunks of sheets by sheet id, one ScoreChunk job each. One
 * saga follows the runs and normalises the exam once they all complete.
 */
export async function publishKeys(
  tx: Tx,
  deps: EvaluationDeps,
  input: PublishBody,
  publishedBy: string,
): Promise<{ publishBatch: string; sagaId: string; versions: PublishedVersion[] }> {
  const now = deps.clock.now();
  const publishBatch = randomUUID();
  const sagaId = randomUUID();
  await tx.insert(saga).values({
    id: sagaId,
    type: 'KEY_PUBLISHED',
    examId: input.examId,
    state: 'RESCORING',
    reason: input.reason,
    createdAt: now,
    updatedAt: now,
  });
  const versions: PublishedVersion[] = [];
  const changes: { shiftId: string; changed: ReturnType<typeof changedQuestions> }[] = [];
  for (const shift of [...input.shifts].sort((a, b) => a.shiftId.localeCompare(b.shiftId))) {
    await lockShift(tx, input.examId, shift.shiftId);
    const previous = await currentKey(tx, input.examId, shift.shiftId);
    if (previous?.status === 'FINAL') {
      throw new HttpError(409, 'KEY_FINAL', `Shift ${shift.shiftId} already has its FINAL key`);
    }
    if (input.status === 'REVISED' && !previous) {
      throw new HttpError(409, 'NO_KEY_TO_REVISE', `Shift ${shift.shiftId} has no key yet`);
    }
    const key: KeyQuestion[] = [...shift.questions]
      .sort((a, b) => a.qNo - b.qNo)
      .map((q) => ({ accepted: [...q.accepted].sort(), dropped: q.dropped }));
    const id = randomUUID();
    await tx.insert(keyVersion).values({
      id,
      examId: input.examId,
      shiftId: shift.shiftId,
      number: (previous?.number ?? 0) + 1,
      status: input.status,
      reason: input.reason,
      parentId: previous?.id ?? null,
      publishBatch,
      contentHash: keyHash(key),
      publishedBy,
      publishedAt: now,
    });
    await tx.insert(keyQuestion).values(
      key.map((q, i) => ({
        keyVersionId: id,
        qNo: i + 1,
        accepted: [...q.accepted],
        dropped: q.dropped,
      })),
    );
    const changed = previous ? changedQuestions(await loadKey(tx, previous.id), key) : null;
    if (changed) changes.push({ shiftId: shift.shiftId, changed });

    // The run's chunks: the shift's scorable sheets now, in sheet id order. A sheet arriving later is scored on
    // arrival (it sees this key once we commit); the run's last chunk sweeps up any sheet still without a mark.
    const sheetIds = (
      await tx
        .select({ id: evalSheet.sheetId })
        .from(evalSheet)
        .where(
          and(
            eq(evalSheet.examId, input.examId),
            eq(evalSheet.shiftId, shift.shiftId),
            eq(evalSheet.state, 'SCORABLE'),
          ),
        )
        .orderBy(asc(evalSheet.sheetId))
    ).map((r) => r.id);
    const size = deps.chunkSize ?? CHUNK_SIZE;
    const ranges: { first: string | null; last: string | null }[] = [];
    for (let i = 0; i < sheetIds.length; i += size) {
      const slice = sheetIds.slice(i, i + size);
      ranges.push({ first: slice[0]!, last: slice[slice.length - 1]! });
    }
    if (ranges.length === 0) ranges.push({ first: null, last: null });
    const runId = randomUUID();
    await tx.insert(scoringRun).values({
      id: runId,
      examId: input.examId,
      shiftId: shift.shiftId,
      keyVersionId: id,
      sagaId,
      totalChunks: ranges.length,
      status: 'RUNNING',
      startedAt: now,
    });
    await tx.insert(scoringChunk).values(
      ranges.map((r, chunkNo) => ({
        runId,
        chunkNo,
        firstSheet: r.first,
        lastSheet: r.last,
        status: 'PENDING' as const,
      })),
    );
    await deps.outbox.addJobs(
      tx,
      queueOf(deps),
      ranges.map((_r, chunkNo) => scoreChunkJob(runId, chunkNo)),
    );
    versions.push({
      keyVersionId: id,
      shiftId: shift.shiftId,
      number: (previous?.number ?? 0) + 1,
      status: input.status,
      runId,
      chunks: ranges.length,
      changedQuestions: changed?.map((c) => c.q) ?? null,
    });
  }
  const describe = (q: KeyQuestion) => (q.dropped ? 'DROPPED' : q.accepted.join(''));
  await deps.outbox.add(tx, {
    type: 'AnswerKeyVersionPublished',
    schemaVersion: '1.0',
    aggregate: { type: 'KeyPublication', id: publishBatch, version: 1 },
    payload: {
      publishBatch,
      examId: input.examId,
      reason: input.reason,
      versions: versions.map((v) => ({
        keyVersionId: v.keyVersionId,
        shiftId: v.shiftId,
        number: v.number,
        status: v.status,
        changedQuestions:
          changes
            .find((c) => c.shiftId === v.shiftId)
            ?.changed.map((c) => ({
              q: c.q,
              from: describe(c.from),
              to: describe(c.to),
              dropped: c.to.dropped,
            })) ?? [],
      })),
    },
  });
  return { publishBatch, sagaId, versions };
}

// ---------------------------------------------------------------- jobs

export const scoreChunkJob = (
  runId: string,
  chunkNo: number,
): NewEvent<{ runId: string; chunkNo: number }> => ({
  type: 'ScoreChunk',
  schemaVersion: '1.0',
  aggregate: { type: 'ScoringChunk', id: `${runId}:${chunkNo}`, version: 1 },
  payload: { runId, chunkNo },
});

export const normaliseJob = (sagaId: string): NewEvent<{ sagaId: string }> => ({
  type: 'Normalise',
  schemaVersion: '1.0',
  aggregate: { type: 'Saga', id: sagaId, version: 1 },
  payload: { sagaId },
});

const chunkBody = z.object({ runId: z.uuid(), chunkNo: z.number().int().min(0) });
const normaliseBody = z.object({ sagaId: z.uuid() });

/** The scoring-worker's handler for `scoring.chunks`. */
export function scoringJobs(deps: EvaluationDeps): Handler {
  return async (envelope, { tx }) => {
    if (envelope.type === 'ScoreChunk') {
      const p = chunkBody.safeParse(envelope.payload);
      if (!p.success) throw new NonRetryableError(`bad ScoreChunk: ${p.error.message}`);
      await scoreChunk(tx, deps, p.data.runId, p.data.chunkNo);
    } else if (envelope.type === 'Normalise') {
      const p = normaliseBody.safeParse(envelope.payload);
      if (!p.success) throw new NonRetryableError(`bad Normalise: ${p.error.message}`);
      await normaliseExam(tx, deps, p.data.sagaId);
    } else {
      throw new NonRetryableError(`scoring-worker does not handle ${envelope.type}`);
    }
  };
}

/**
 * Scores one chunk in the job's transaction, which commits before the ack (FR-SCORE-004). The chunk row is locked and
 * must be PENDING, so a redelivery does nothing; marks are unique per (sheet, key version), so nothing is scored twice.
 * The chunk that leaves no chunk PENDING closes the run (with the run row locked, so two last chunks finishing
 * together cannot both miss it).
 */
export async function scoreChunk(
  tx: Tx,
  deps: EvaluationDeps,
  runId: string,
  chunkNo: number,
): Promise<void> {
  const [chunk] = await tx
    .select()
    .from(scoringChunk)
    .where(and(eq(scoringChunk.runId, runId), eq(scoringChunk.chunkNo, chunkNo)))
    .for('update');
  if (!chunk) throw new NonRetryableError(`no chunk ${runId}:${chunkNo}`);
  if (chunk.status === 'DONE') {
    deps.logger.debug({ runId, chunkNo }, 'chunk already done; job skipped');
    return;
  }
  const [run] = await tx.select().from(scoringRun).where(eq(scoringRun.id, runId));
  const key = await loadKey(tx, run!.keyVersionId);
  let scored = 0;
  if (chunk.firstSheet && chunk.lastSheet) {
    const sheets = await tx
      .select()
      .from(evalSheet)
      .where(
        and(
          eq(evalSheet.examId, run!.examId),
          eq(evalSheet.shiftId, run!.shiftId),
          eq(evalSheet.state, 'SCORABLE'),
          gte(evalSheet.sheetId, chunk.firstSheet),
          lte(evalSheet.sheetId, chunk.lastSheet),
        ),
      );
    scored = await scoreSheets(tx, deps, run!, key, sheets);
  }
  await deps.onChunkScored?.(runId, chunkNo);
  const [locked] = await tx.select().from(scoringRun).where(eq(scoringRun.id, runId)).for('update');
  await tx
    .update(scoringChunk)
    .set({ status: 'DONE', scored, completedAt: deps.clock.now() })
    .where(and(eq(scoringChunk.runId, runId), eq(scoringChunk.chunkNo, chunkNo)));
  const [pending] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(scoringChunk)
    .where(and(eq(scoringChunk.runId, runId), eq(scoringChunk.status, 'PENDING')));
  if (pending!.n === 0 && locked!.status === 'RUNNING') await completeRun(tx, deps, locked!, key);
}

async function completeRun(tx: Tx, deps: EvaluationDeps, run: Run, key: readonly KeyQuestion[]) {
  await lockShift(tx, run.examId, run.shiftId);
  // Sheets that arrived while the run was going and were not scored on arrival (they came before the key committed).
  const missed = await tx
    .select({ sheet: evalSheet })
    .from(evalSheet)
    .leftJoin(
      mark,
      and(eq(mark.sheetId, evalSheet.sheetId), eq(mark.keyVersionId, run.keyVersionId)),
    )
    .where(
      and(
        eq(evalSheet.examId, run.examId),
        eq(evalSheet.shiftId, run.shiftId),
        eq(evalSheet.state, 'SCORABLE'),
        isNull(mark.id),
      ),
    );
  const swept = await scoreSheets(
    tx,
    deps,
    run,
    key,
    missed.map((m) => m.sheet),
  );
  const [count] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(mark)
    .where(eq(mark.keyVersionId, run.keyVersionId));
  await tx
    .update(scoringRun)
    .set({ status: 'COMPLETED', sheetCount: count!.n, completedAt: deps.clock.now() })
    .where(eq(scoringRun.id, run.id));
  await deps.outbox.add(tx, {
    type: 'ScoringRunCompleted',
    schemaVersion: '1.0',
    aggregate: { type: 'ScoringRun', id: run.id, version: 1 },
    payload: {
      runId: run.id,
      examId: run.examId,
      shiftId: run.shiftId,
      keyVersionId: run.keyVersionId,
      sheetCount: count!.n,
    },
  });
  if (swept > 0) deps.logger.info({ runId: run.id, swept }, 'scored sheets the chunks missed');
  // The saga moves on once all of its runs are complete.
  const [s] = await tx.select().from(saga).where(eq(saga.id, run.sagaId)).for('update');
  if (s?.state !== 'RESCORING') return;
  const [open] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(scoringRun)
    .where(and(eq(scoringRun.sagaId, run.sagaId), eq(scoringRun.status, 'RUNNING')));
  if (open!.n > 0) return;
  await tx
    .update(saga)
    .set({ state: 'NORMALISING', updatedAt: deps.clock.now() })
    .where(eq(saga.id, s.id));
  await deps.outbox.addJob(tx, queueOf(deps), normaliseJob(s.id));
}

/** Starts a normalisation of the exam on request (e.g. after late sheets): a saga straight to NORMALISING. */
export async function requestNormalisation(
  tx: Tx,
  deps: EvaluationDeps,
  examId: string,
  reason: string,
): Promise<string> {
  const id = randomUUID();
  const now = deps.clock.now();
  await tx.insert(saga).values({
    id,
    type: 'NORMALISE',
    examId,
    state: 'NORMALISING',
    reason,
    createdAt: now,
    updatedAt: now,
  });
  await deps.outbox.addJob(tx, queueOf(deps), normaliseJob(id));
  return id;
}

/**
 * Normalises the exam against every shift's current key (FR-SCORE-008, 009), once per saga. Every shift that has sheets
 * or a key must have a current key whose run is complete; otherwise the saga ends without a version and says why (a
 * later saga normalises when the rest is ready). Population: the scorable sheets' marks under the current keys.
 */
export async function normaliseExam(tx: Tx, deps: EvaluationDeps, sagaId: string): Promise<void> {
  const [s] = await tx.select().from(saga).where(eq(saga.id, sagaId)).for('update');
  if (!s) throw new NonRetryableError(`no saga ${sagaId}`);
  if (s.state !== 'NORMALISING') return;
  // One normalisation of an exam at a time, so version numbers stay dense.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`eval:normalise:${s.examId}`}))`);
  const finish = async (outcome: SagaOutcome) => {
    await tx
      .update(saga)
      .set({ state: 'DONE', outcome, updatedAt: deps.clock.now() })
      .where(eq(saga.id, sagaId));
  };
  const shifts = (
    await tx.execute<{ shift_id: string }>(sql`
      SELECT shift_id FROM eval_sheet WHERE exam_id = ${s.examId}
      UNION SELECT shift_id FROM key_version WHERE exam_id = ${s.examId}
      ORDER BY 1`)
  ).rows.map((r) => r.shift_id);
  const keys: Record<string, string> = {};
  const missing: string[] = [];
  for (const shiftId of shifts) {
    const k = await currentKey(tx, s.examId, shiftId);
    const [run] = k
      ? await tx.select().from(scoringRun).where(eq(scoringRun.keyVersionId, k.id))
      : [];
    if (!k || run?.status !== 'COMPLETED') missing.push(shiftId);
    else keys[shiftId] = k.id;
  }
  if (missing.length > 0) {
    await finish({ skipped: 'SHIFTS_WITHOUT_KEY', shifts: missing });
    return;
  }
  const rows = await tx
    .select({
      markId: mark.id,
      shiftId: evalSheet.shiftId,
      rollNo: evalSheet.rollNo,
      candidateId: evalCandidate.candidateId,
      rawQuarters: mark.rawQuarters,
      wrong: mark.wrong,
    })
    .from(mark)
    .innerJoin(evalSheet, eq(evalSheet.sheetId, mark.sheetId))
    .leftJoin(
      evalCandidate,
      and(eq(evalCandidate.examId, evalSheet.examId), eq(evalCandidate.rollNo, evalSheet.rollNo)),
    )
    .where(and(inArray(mark.keyVersionId, Object.values(keys)), eq(evalSheet.state, 'SCORABLE')));
  if (rows.length === 0) {
    await finish({ skipped: 'NO_MARKS' });
    return;
  }
  const result = normalise(
    rows.map((r) => ({ id: r.markId, shiftId: r.shiftId, rawQuarters: r.rawQuarters })),
  );
  const normalisedById = new Map(result.marks.map((m) => [m.id, m.normalisedHundredths]));
  const hash = resultHash(
    rows.map((r) => ({ ...r, normalisedHundredths: normalisedById.get(r.markId)! })),
  );
  const [last] = await tx
    .select({ n: max(normalisationVersion.number) })
    .from(normalisationVersion)
    .where(eq(normalisationVersion.examId, s.examId));
  const number = (last?.n ?? 0) + 1;
  const id = randomUUID();
  await tx.insert(normalisationVersion).values({
    id,
    examId: s.examId,
    number,
    keyVersions: keys,
    shiftStats: result.shiftStats,
    overallStats: result.overall,
    ruleVersion: NORMALISATION_RULE_VERSION,
    reason: s.reason,
    sagaId,
    resultHash: hash,
    createdAt: deps.clock.now(),
  });
  for (let i = 0; i < rows.length; i += 1_000) {
    await tx.insert(normalisedMark).values(
      rows.slice(i, i + 1_000).map((r) => ({
        normalisationVersionId: id,
        markId: r.markId,
        shiftId: r.shiftId,
        rollNo: r.rollNo,
        candidateId: r.candidateId,
        rawQuarters: r.rawQuarters,
        normalisedHundredths: Number(normalisedById.get(r.markId)!),
        wrong: r.wrong,
      })),
    );
  }
  const flat = Object.entries(result.shiftStats).filter(([, x]) => x.sdZero);
  if (flat.length > 0) {
    deps.logger.warn(
      { alert: 'SHIFT_SD_ZERO', examId: s.examId, shifts: flat.map(([k]) => k) },
      'a shift has no spread of marks: its candidates get the overall mean',
    );
  }
  await deps.outbox.add(tx, {
    type: 'NormalisationComputed',
    schemaVersion: '1.0',
    aggregate: { type: 'Normalisation', id: s.examId, version: number },
    payload: {
      normalisationVersionId: id,
      examId: s.examId,
      number,
      keyVersions: keys,
      shiftStats: result.shiftStats,
      overallStats: result.overall,
      ruleVersion: NORMALISATION_RULE_VERSION,
      resultHash: hash.toString('hex'),
      marks: rows.length,
      reason: s.reason,
    },
  });
  await finish({ normalisationVersionId: id, number });
}

// ---------------------------------------------------------------- arrivals

/**
 * A sheet the machine read is scored on arrival against its shift's current key, if the shift has one (the run that
 * key started records the mark). Called from the SheetAccepted projection, in its transaction.
 */
export async function scoreOnArrival(tx: Tx, deps: EvaluationDeps, sheet: Sheet): Promise<void> {
  const k = await currentKey(tx, sheet.examId, sheet.shiftId);
  if (!k) return;
  const [run] = await tx.select().from(scoringRun).where(eq(scoringRun.keyVersionId, k.id));
  await scoreSheets(tx, deps, run!, await loadKey(tx, k.id), [sheet]);
}

export { lockShift };
