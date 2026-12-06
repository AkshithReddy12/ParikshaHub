/** Scanning hub, answer key and alert helpers: what the screens check before the services check it again. */

/** Questions on every answer sheet (SRS §6.7). */
export const QUESTIONS = 150;
/** Sheets in one batch, at most (as the scanning service allows). */
export const MAX_BATCH = 5_000;

const PART = /^[A-Za-z0-9_-]{1,64}$/;
export const isPart = (value: string): boolean => PART.test(value);

/** A sheet file named `{rollNo}.png` (serial 1) or `{rollNo}~{serial}.png`, as `pnpm sample-sheets` writes them. */
export function sheetOf(fileName: string): { rollNo: string; serial: string } | null {
  const m = /^([A-Za-z0-9_-]{1,64}?)(?:~([A-Za-z0-9_-]{1,64}))?\.png$/i.exec(fileName);
  return m ? { rollNo: m[1]!, serial: m[2] ?? '1' } : null;
}

/** The logical sheet key (FR-SCAN-003). */
export const sheetKey = (examId: string, shiftId: string, rollNo: string, serial: string) =>
  `${examId}:${shiftId}:${rollNo}:${serial}`;

export interface PickedSheet {
  readonly file: File;
  readonly sheetKey: string;
}

/** The batch's sheets from the files picked, or the first reason they cannot be sent. Other files are left out. */
export function pickSheets(
  files: readonly File[],
  examId: string,
  shiftId: string,
): { sheets: PickedSheet[]; skipped: string[]; problem: string | null } {
  const sheets: PickedSheet[] = [];
  const skipped: string[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    const s = sheetOf(file.name);
    if (!s) {
      skipped.push(file.name);
      continue;
    }
    const key = sheetKey(examId, shiftId, s.rollNo, s.serial);
    if (seen.has(key)) return { sheets, skipped, problem: `${file.name} is picked twice` };
    seen.add(key);
    if (file.size === 0) return { sheets, skipped, problem: `${file.name} is empty` };
    sheets.push({ file, sheetKey: key });
  }
  if (sheets.length > MAX_BATCH) {
    return { sheets, skipped, problem: `A batch holds at most ${MAX_BATCH} sheets` };
  }
  sheets.sort((a, b) => a.sheetKey.localeCompare(b.sheetKey));
  return { sheets, skipped, problem: null };
}

export interface KeyQuestion {
  readonly qNo: number;
  readonly accepted: string[];
  readonly dropped: boolean;
}

/**
 * An answer key typed or loaded as text: 150 entries, separated by spaces, commas or new lines, in question order.
 * An entry is the accepted option or options (A, or AC when both are right), or X for a dropped question.
 */
export function parseKey(
  text: string,
): { questions: KeyQuestion[]; problem: null } | { questions: null; problem: string } {
  const entries = text
    .toUpperCase()
    .split(/[\s,;]+/)
    .filter(Boolean);
  if (entries.length !== QUESTIONS) {
    return {
      questions: null,
      problem: `The key has ${entries.length} answers; it needs ${QUESTIONS}`,
    };
  }
  const questions: KeyQuestion[] = [];
  for (const [i, e] of entries.entries()) {
    if (e === 'X') {
      questions.push({ qNo: i + 1, accepted: [], dropped: true });
      continue;
    }
    if (!/^[ABCD]{1,4}$/.test(e) || new Set(e).size !== e.length) {
      return {
        questions: null,
        problem: `Question ${i + 1}: "${e}" is not A to D (or X to drop it)`,
      };
    }
    questions.push({ qNo: i + 1, accepted: [...e].sort(), dropped: false });
  }
  return { questions, problem: null };
}

/** A key as the text the form takes, five answers a line (to edit the current key into a revision). */
export function keyText(questions: readonly Pick<KeyQuestion, 'accepted' | 'dropped'>[]): string {
  const entries = questions.map((q) => (q.dropped ? 'X' : q.accepted.join('')));
  const lines: string[] = [];
  for (let i = 0; i < entries.length; i += 5) lines.push(entries.slice(i, i + 5).join(' '));
  return lines.join('\n');
}

/** The questions two keys differ on, by number. */
export function changedQuestions(
  before: readonly Pick<KeyQuestion, 'accepted' | 'dropped'>[],
  after: readonly Pick<KeyQuestion, 'accepted' | 'dropped'>[],
): number[] {
  const text = (q: Pick<KeyQuestion, 'accepted' | 'dropped'>) =>
    q.dropped ? 'X' : [...q.accepted].sort().join('');
  return after.flatMap((q, i) => (before[i] && text(before[i]) === text(q) ? [] : [i + 1]));
}

export type KeyStatus = 'PROVISIONAL' | 'REVISED' | 'FINAL';

/** The statuses a shift's next key may have: a first key cannot be a revision, and nothing follows a FINAL key. */
export function nextKeyStatuses(current: KeyStatus | undefined): KeyStatus[] {
  if (current === 'FINAL') return [];
  return current ? ['REVISED', 'FINAL'] : ['PROVISIONAL', 'FINAL'];
}
