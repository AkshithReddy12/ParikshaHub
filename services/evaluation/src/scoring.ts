import { createHash } from 'node:crypto';

/** Questions per paper (SRS §6.7). */
export const QUESTIONS = 150;

/**
 * The marking rules (SRS §5.5), versioned so every mark says which rules made it (FR-SCORE-002):
 * correct +1, wrong -0.25, blank 0; several bubbles are correct only when the key accepts every one of them;
 * a dropped question gives +1 whatever was marked; a mark the scanner could not tell ('?') counts as blank until
 * manual review (Scenario 8) decides it.
 */
export const SCORING_RULE_VERSION = 'v1';

export const OPTIONS = ['A', 'B', 'C', 'D'] as const;

/** One question of a key version. */
export interface KeyQuestion {
  readonly accepted: readonly string[];
  readonly dropped: boolean;
}

export type Outcome = 'C' | 'W' | 'B' | 'U' | 'D';

/** What each outcome is worth, in quarter marks. */
export const QUARTERS: Record<Outcome, number> = { C: 4, W: -1, B: 0, U: 0, D: 4 };

export interface Score {
  /** Raw mark in quarter marks: exact, so 37.75 is 151. */
  readonly rawQuarters: number;
  readonly correct: number;
  readonly wrong: number;
  readonly blank: number;
  readonly droppedAwarded: number;
  /** One letter per question (C, W, B, U, D). */
  readonly outcomes: string;
}

/** The outcome of one marked question against one key question. */
export function outcomeOf(marked: string, key: KeyQuestion): Outcome {
  if (key.dropped) return 'D';
  if (marked === '') return 'B';
  if (marked === '?') return 'U';
  const options = [...marked];
  return options.every((o) => key.accepted.includes(o)) ? 'C' : 'W';
}

/** Scores one sheet's 150 responses against a whole key. */
export function scoreSheet(responses: readonly string[], key: readonly KeyQuestion[]): Score {
  if (responses.length !== QUESTIONS || key.length !== QUESTIONS) {
    throw new Error(`need ${QUESTIONS} responses and key questions`);
  }
  let rawQuarters = 0;
  const counts = { C: 0, W: 0, B: 0, U: 0, D: 0 };
  let outcomes = '';
  for (let i = 0; i < QUESTIONS; i++) {
    const o = outcomeOf(responses[i]!, key[i]!);
    counts[o]++;
    rawQuarters += QUARTERS[o];
    outcomes += o;
  }
  return {
    rawQuarters,
    correct: counts.C,
    wrong: counts.W,
    blank: counts.B + counts.U,
    droppedAwarded: counts.D,
    outcomes,
  };
}

/** A raw mark in quarters as a decimal string with 2 places: 151 → "37.75", -3 → "-0.75". */
export function quartersToMarks(q: number): string {
  const sign = q < 0 ? '-' : '';
  const abs = Math.abs(q);
  return `${sign}${Math.floor(abs / 4)}.${String((abs % 4) * 25).padStart(2, '0')}`;
}

/** A stable fingerprint of a key's content, so an unchanged republication is visible. */
export function keyHash(key: readonly KeyQuestion[]): Buffer {
  const h = createHash('sha256');
  key.forEach((q, i) =>
    h.update(`${i + 1}:${q.dropped ? 'X' : [...q.accepted].sort().join('')}\n`),
  );
  return h.digest();
}

export interface QuestionChange {
  readonly q: number;
  readonly from: KeyQuestion;
  readonly to: KeyQuestion;
}

/** The questions whose accepted options or dropped flag differ between two keys (FR-KEY-005). */
export function changedQuestions(
  from: readonly KeyQuestion[],
  to: readonly KeyQuestion[],
): QuestionChange[] {
  const same = (a: KeyQuestion, b: KeyQuestion) =>
    a.dropped === b.dropped && [...a.accepted].sort().join('') === [...b.accepted].sort().join('');
  const changes: QuestionChange[] = [];
  for (let i = 0; i < QUESTIONS; i++) {
    if (!same(from[i]!, to[i]!)) changes.push({ q: i + 1, from: from[i]!, to: to[i]! });
  }
  return changes;
}
