import { and, asc, eq, inArray } from 'drizzle-orm';
import { loadKey, type EvaluationDatabase } from './evaluation.js';
import { hundredthsToMarks } from './normalise.js';
import {
  evalCandidate,
  evalSheet,
  keyVersion,
  mark,
  normalisationVersion,
  normalisedMark,
} from './schema.js';
import {
  QUARTERS,
  changedQuestions,
  outcomeOf,
  quartersToMarks,
  type KeyQuestion,
  type Outcome,
} from './scoring.js';

const OUTCOME: Record<Outcome, string> = {
  C: 'CORRECT',
  W: 'WRONG',
  B: 'BLANK',
  U: 'UNREADABLE',
  D: 'DROPPED',
};
const describe = (q: KeyQuestion) => (q.dropped ? 'DROPPED' : q.accepted.join(','));
const signed = (quarters: number) => (quarters > 0 ? '+' : '') + quartersToMarks(quarters);
const signedHundredths = (h: number) => (h > 0 ? '+' : '') + hundredthsToMarks(h);

/**
 * A candidate's marks and why they changed: one entry per key version the sheet was scored against, and for each key
 * revision the questions that changed, what the candidate marked, the outcome before and after, and the change to
 * the raw mark; then every normalisation that included the sheet and the change to the normalised mark (Scenario 10).
 */
export async function explainSheet(db: EvaluationDatabase['db'], examId: string, rollNo: string) {
  const sheets = await db
    .select()
    .from(evalSheet)
    .where(and(eq(evalSheet.examId, examId), eq(evalSheet.rollNo, rollNo)));
  const sheet = sheets[0];
  if (!sheet) return undefined;
  const marks = await db
    .select({ mark, key: keyVersion })
    .from(mark)
    .innerJoin(keyVersion, eq(keyVersion.id, mark.keyVersionId))
    .where(eq(mark.sheetId, sheet.sheetId))
    .orderBy(asc(keyVersion.number));
  const keys = new Map<string, KeyQuestion[]>();
  const keyOf = async (id: string) => {
    if (!keys.has(id)) keys.set(id, await loadKey(db, id));
    return keys.get(id)!;
  };
  const revisions = [];
  for (let i = 1; i < marks.length; i++) {
    const before = marks[i - 1]!;
    const after = marks[i]!;
    const changes = changedQuestions(await keyOf(before.key.id), await keyOf(after.key.id));
    revisions.push({
      fromKey: before.key.number,
      toKey: after.key.number,
      reason: after.key.reason,
      questions: changes.map((c) => {
        const marked = sheet.responses[c.q - 1]!;
        const was = outcomeOf(marked, c.from);
        const now = outcomeOf(marked, c.to);
        return {
          q: c.q,
          marked,
          key: { from: describe(c.from), to: describe(c.to) },
          outcome: { from: OUTCOME[was], to: OUTCOME[now] },
          change: signed(QUARTERS[now] - QUARTERS[was]),
        };
      }),
      raw: {
        from: quartersToMarks(before.mark.rawQuarters),
        to: quartersToMarks(after.mark.rawQuarters),
        change: signed(after.mark.rawQuarters - before.mark.rawQuarters),
      },
    });
  }
  const normalised =
    marks.length === 0
      ? []
      : await db
          .select({ n: normalisedMark, v: normalisationVersion })
          .from(normalisedMark)
          .innerJoin(
            normalisationVersion,
            eq(normalisationVersion.id, normalisedMark.normalisationVersionId),
          )
          .where(
            inArray(
              normalisedMark.markId,
              marks.map((m) => m.mark.id),
            ),
          )
          .orderBy(asc(normalisationVersion.number));
  const keyNumber = new Map(marks.map((m) => [m.mark.id, m.key.number]));
  return {
    examId,
    shiftId: sheet.shiftId,
    rollNo,
    sheetState: sheet.state,
    marks: marks.map(({ mark: m, key }) => ({
      keyVersion: key.number,
      keyStatus: key.status,
      raw: quartersToMarks(m.rawQuarters),
      correct: m.correct,
      wrong: m.wrong,
      blank: m.blank,
      droppedAwarded: m.droppedAwarded,
      scoringRuleVersion: m.scoringRuleVersion,
      scoredAt: m.scoredAt.toISOString(),
    })),
    revisions,
    normalised: normalised.map(({ n, v }, i) => ({
      normalisationVersion: v.number,
      keyVersion: keyNumber.get(n.markId),
      raw: quartersToMarks(n.rawQuarters),
      normalised: hundredthsToMarks(n.normalisedHundredths),
      ...(i > 0
        ? {
            change: signedHundredths(
              n.normalisedHundredths - normalised[i - 1]!.n.normalisedHundredths,
            ),
          }
        : {}),
      computedAt: v.createdAt.toISOString(),
    })),
  };
}

/** The candidate's own explanations: their roll number in each exam, from the session's candidate. */
export async function explainCandidate(db: EvaluationDatabase['db'], candidateId: string) {
  const rolls = await db
    .select()
    .from(evalCandidate)
    .where(eq(evalCandidate.candidateId, candidateId));
  const exams = [];
  for (const r of rolls) {
    const explained = await explainSheet(db, r.examId, r.rollNo);
    exams.push(explained ?? { examId: r.examId, rollNo: r.rollNo, sheetState: null, marks: [] });
  }
  return { exams };
}
