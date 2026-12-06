import { rollNo as defaultRoll } from './batch.js';
import { QUESTIONS, drawSheet, prng, randomResponses } from './sheet.js';

/** At most this many sheets per sample folder: the web upload is shown with a small sample, never a whole shift. */
export const MAX_SAMPLE = 30;

export interface SampleOptions {
  readonly examId: string;
  readonly shiftId: string;
  readonly count: number;
  /** Roll numbers to use, in order (e.g. a demo candidate's R00000003); the rest count up from `firstRoll`. */
  readonly rolls: readonly string[];
  readonly firstRoll: number;
  readonly seed: number;
  /** Sheet indexes (0-based) cut short, as a scanner that stopped mid-page would: the ingest quarantines them. */
  readonly corrupt: readonly number[];
}

export interface SampleFile {
  readonly name: string;
  readonly bytes: Buffer;
}

const OPTIONS = ['A', 'B', 'C', 'D'];

/** Reads `--name value` flags; anything unknown or out of range is an error, so a typo never makes 9 lakh sheets. */
export function parseSampleArgs(argv: readonly string[]): SampleOptions & { out: string } {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i]!;
    if (name === '--') continue;
    const value = argv[i + 1];
    if (!name.startsWith('--') || value === undefined || value.startsWith('--')) {
      throw new Error(`expected --flag value, got ${name}`);
    }
    flags.set(name.slice(2), value);
    i++;
  }
  const known = ['out', 'count', 'shift', 'exam', 'rolls', 'first-roll', 'seed', 'corrupt'];
  for (const k of flags.keys()) if (!known.includes(k)) throw new Error(`unknown flag --${k}`);
  const int = (k: string, fallback: number) => {
    const v = flags.get(k);
    if (v === undefined) return fallback;
    if (!/^\d+$/.test(v)) throw new Error(`--${k} must be a whole number`);
    return Number(v);
  };
  const count = int('count', 20);
  if (count < 1 || count > MAX_SAMPLE) throw new Error(`--count must be 1 to ${MAX_SAMPLE}`);
  const list = (k: string) =>
    (flags.get(k) ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  const rolls = list('rolls');
  for (const r of rolls) {
    if (!/^[A-Za-z0-9_]{1,64}$/.test(r)) throw new Error(`--rolls: ${r} is not a roll number`);
  }
  if (rolls.length > count) throw new Error('--rolls lists more roll numbers than --count');
  const corrupt = list('corrupt').map((c) => {
    if (!/^\d+$/.test(c) || Number(c) < 1 || Number(c) > count) {
      throw new Error(`--corrupt takes sheet numbers from 1 to ${count}`);
    }
    return Number(c) - 1;
  });
  return {
    out: flags.get('out') ?? 'sample-sheets',
    examId: flags.get('exam') ?? 'EXAM-2026',
    shiftId: flags.get('shift') ?? 'S1',
    count,
    rolls,
    firstRoll: int('first-roll', 900_000_001),
    seed: int('seed', 1),
    corrupt,
  };
}

/** A random answer key in the web screen's format: one entry per question, five to a line. */
export function sampleKey(seed: number): string {
  const next = prng(seed * 7_919 + 13);
  const entries = Array.from({ length: QUESTIONS }, () => OPTIONS[Math.floor(next() * 4)]!);
  const lines: string[] = [];
  for (let i = 0; i < entries.length; i += 5) lines.push(entries.slice(i, i + 5).join(' '));
  return `${lines.join('\n')}\n`;
}

/**
 * The files of a sample folder: one PNG per sheet named `{rollNo}.png` (serial 1), as the hub screen expects, and the
 * shift's answer key. Same options, same bytes.
 */
export function sampleFiles(o: SampleOptions): SampleFile[] {
  const sheets = Array.from({ length: o.count }, (_v, i): SampleFile => {
    const rollNo = o.rolls[i] ?? defaultRoll(o.firstRoll + i);
    const bytes = drawSheet({
      examId: o.examId,
      shiftId: o.shiftId,
      rollNo,
      serial: '1',
      responses: randomResponses(o.seed * 1_000_003 + o.firstRoll + i),
    });
    return {
      name: `${rollNo}.png`,
      bytes: o.corrupt.includes(i) ? bytes.subarray(0, 1_500) : bytes,
    };
  });
  return [
    ...sheets,
    { name: `answer-key-${o.shiftId}.txt`, bytes: Buffer.from(sampleKey(o.seed)) },
  ];
}
