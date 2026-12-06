import {
  HttpError,
  createHttpApp,
  idempotent,
  jsonBody,
  requireIdempotencyKey,
  requireIdentity,
  type HealthRegistry,
  type Identity,
} from '@ph/platform';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import type { Express, Request } from 'express';
import { z } from 'zod';
import {
  publishBody,
  publishKeys,
  requestNormalisation,
  type EvaluationDatabase,
  type EvaluationDeps,
} from './evaluation.js';
import { explainCandidate, explainSheet } from './explain.js';
import {
  evalSheet,
  keyQuestion,
  keyVersion,
  normalisationVersion,
  saga,
  scoringChunk,
  scoringRun,
} from './schema.js';

export interface EvaluationApiDeps extends EvaluationDeps {
  readonly db: EvaluationDatabase['db'];
  readonly identitySecret: string;
  readonly health?: HealthRegistry;
  /** Called after keys or a normalisation request commit: the relay sends the jobs now. */
  readonly onRecorded?: () => void;
}

const examQuery = z.object({ examId: z.string().min(1).max(64) });
const normaliseBody = z.object({
  examId: z.string().min(1).max(64),
  reason: z.string().trim().min(3).max(500),
});

/** The evaluation API (openapi.yaml, Admin and Results). */
export function buildEvaluation(deps: EvaluationApiDeps): Express {
  const { db, clock } = deps;
  const controller = requireIdentity(deps.identitySecret, ['CONTROLLER']);
  const reader = requireIdentity(deps.identitySecret, ['CONTROLLER', 'BOARD_ADMIN']);
  const candidate = requireIdentity(deps.identitySecret, ['CANDIDATE']);
  const identity = (req: Request) => req.identity as Identity;

  return createHttpApp(
    { logger: deps.logger, ...(deps.health ? { health: deps.health } : {}) },
    (app) => {
      // FR-KEY-004 to 006: new numbered versions for every shift named, atomically, each starting a scoring run.
      app.post('/admin/answer-keys', controller, ...jsonBody, async (req, res) => {
        const input = publishBody.parse(req.body);
        const key = requireIdempotencyKey(req.get('idempotency-key'));
        const result = await db.transaction((tx) =>
          idempotent(
            tx,
            { scope: `evaluation:keys:${identity(req).userId}`, key, request: input, clock },
            async () => ({
              statusCode: 201,
              body: await publishKeys(tx, deps, input, identity(req).userId),
            }),
          ),
        );
        deps.onRecorded?.();
        res.status(result.statusCode).json(result.body);
      });

      // Every key version of an exam's shifts, newest first, with the current one's questions.
      app.get('/admin/answer-keys', reader, async (req, res) => {
        const { examId } = examQuery.parse(req.query);
        const shiftId = z.string().min(1).optional().parse(req.query.shiftId);
        const versions = await db
          .select()
          .from(keyVersion)
          .where(
            and(
              eq(keyVersion.examId, examId),
              shiftId ? eq(keyVersion.shiftId, shiftId) : undefined,
            ),
          )
          .orderBy(asc(keyVersion.shiftId), desc(keyVersion.number));
        const current = new Map<string, (typeof versions)[number]>();
        for (const v of versions) if (!current.has(v.shiftId)) current.set(v.shiftId, v);
        const shifts = [];
        for (const [sid, v] of current) {
          const questions = await db
            .select()
            .from(keyQuestion)
            .where(eq(keyQuestion.keyVersionId, v.id))
            .orderBy(asc(keyQuestion.qNo));
          shifts.push({
            shiftId: sid,
            current: {
              keyVersionId: v.id,
              number: v.number,
              status: v.status,
              questions: questions.map((q) => ({
                qNo: q.qNo,
                accepted: q.accepted,
                dropped: q.dropped,
              })),
            },
            versions: versions
              .filter((x) => x.shiftId === sid)
              .map((x) => ({
                keyVersionId: x.id,
                number: x.number,
                status: x.status,
                reason: x.reason,
                publishBatch: x.publishBatch,
                publishedAt: x.publishedAt.toISOString(),
              })),
          });
        }
        res.json({ examId, shifts });
      });

      // Progress: sheets, every run and its chunks, the latest sagas and normalisation.
      app.get('/admin/scoring', reader, async (req, res) => {
        const { examId } = examQuery.parse(req.query);
        const sheets = await db
          .select({
            shiftId: evalSheet.shiftId,
            state: evalSheet.state,
            n: sql<number>`count(*)::int`,
          })
          .from(evalSheet)
          .where(eq(evalSheet.examId, examId))
          .groupBy(evalSheet.shiftId, evalSheet.state);
        const runs = await db
          .select({
            run: scoringRun,
            keyNumber: keyVersion.number,
            done: sql<number>`(SELECT count(*)::int FROM ${scoringChunk}
                               WHERE ${scoringChunk.runId} = ${scoringRun.id} AND ${scoringChunk.status} = 'DONE')`,
          })
          .from(scoringRun)
          .innerJoin(keyVersion, eq(keyVersion.id, scoringRun.keyVersionId))
          .where(eq(scoringRun.examId, examId))
          .orderBy(asc(scoringRun.shiftId), asc(keyVersion.number));
        const sagas = await db
          .select()
          .from(saga)
          .where(eq(saga.examId, examId))
          .orderBy(desc(saga.createdAt))
          .limit(20);
        const [latest] = await db
          .select()
          .from(normalisationVersion)
          .where(eq(normalisationVersion.examId, examId))
          .orderBy(desc(normalisationVersion.number))
          .limit(1);
        res.json({
          examId,
          sheets,
          runs: runs.map(({ run, keyNumber, done }) => ({
            runId: run.id,
            shiftId: run.shiftId,
            keyVersion: keyNumber,
            status: run.status,
            chunks: { total: run.totalChunks, done },
            sheetCount: run.sheetCount,
            sagaId: run.sagaId,
          })),
          sagas: sagas.map((s) => ({
            sagaId: s.id,
            type: s.type,
            state: s.state,
            reason: s.reason,
            outcome: s.outcome,
            updatedAt: s.updatedAt.toISOString(),
          })),
          normalisation: latest
            ? {
                normalisationVersionId: latest.id,
                number: latest.number,
                keyVersions: latest.keyVersions,
                shiftStats: latest.shiftStats,
                overallStats: latest.overallStats,
                ruleVersion: latest.ruleVersion,
                resultHash: latest.resultHash.toString('hex'),
                createdAt: latest.createdAt.toISOString(),
              }
            : null,
        });
      });

      // A new normalisation on request (e.g. after sheets arrived late); keys normalise on their own.
      app.post('/admin/normalisation', controller, ...jsonBody, async (req, res) => {
        const input = normaliseBody.parse(req.body);
        const key = requireIdempotencyKey(req.get('idempotency-key'));
        const result = await db.transaction((tx) =>
          idempotent(
            tx,
            { scope: `evaluation:normalise:${identity(req).userId}`, key, request: input, clock },
            async () => ({
              statusCode: 202,
              body: { sagaId: await requestNormalisation(tx, deps, input.examId, input.reason) },
            }),
          ),
        );
        deps.onRecorded?.();
        res.status(result.statusCode).json(result.body);
      });

      // One roll number's marks and their explanation (board staff; candidates use /me/marks).
      app.get('/admin/marks', reader, async (req, res) => {
        const { examId } = examQuery.parse(req.query);
        const rollNo = z.string().min(1).max(64).parse(req.query.rollNo);
        const explained = await explainSheet(db, examId, rollNo);
        if (!explained) throw new HttpError(404, 'NO_SHEET', 'No sheet for this roll number');
        res.json(explained);
      });

      // Invariant 10: the candidate comes from the session, never from the request.
      app.get('/me/marks', candidate, async (req, res) => {
        const candidateId = identity(req).candidateId;
        if (!candidateId)
          throw new HttpError(403, 'NOT_A_CANDIDATE', 'This session has no candidate');
        res.json(await explainCandidate(db, candidateId));
      });
    },
  );
}
