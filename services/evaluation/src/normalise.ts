import { createHash } from 'node:crypto';

/**
 * Shift normalisation (FR-SCORE-008), in exact integer arithmetic:
 *   normalised = (raw - shift mean) / shift SD x overall SD + overall mean
 * with population statistics (divide by N). Raw marks are whole quarter marks, so every sum is an exact integer; the
 * only irrational step is a square root, taken to 40 decimal places, and only the final value is rounded: to 2
 * places, half-up (a tie goes away from zero); a value that can be exactly on a tie is computed exactly. A shift whose SD is 0 gets the overall mean and is flagged.
 */
export const NORMALISATION_RULE_VERSION = 'pop-sd/half-up/2dp';

/** Fixed point: values are integers scaled by 10^40. */
const DIGITS = 40n;
const SCALE = 10n ** DIGITS;

export interface RawEntry {
  /** What the result row is keyed by (the mark id). */
  readonly id: string;
  readonly shiftId: string;
  readonly rawQuarters: number;
}

export interface Stats {
  readonly n: number;
  readonly sumQuarters: string;
  readonly sumSqQuarters: string;
  /** In marks, 12 places (truncated): for display; the computation uses the exact sums. */
  readonly mean: string;
  readonly sd: string;
  readonly sdZero?: boolean;
}

export interface Normalised {
  readonly id: string;
  readonly shiftId: string;
  readonly rawQuarters: number;
  /** Rounded to 2 places, in hundredths of a mark. */
  readonly normalisedHundredths: bigint;
}

export interface NormalisationResult {
  readonly shiftStats: Record<string, Stats>;
  readonly overall: Stats;
  readonly marks: Normalised[];
}

function isqrt(n: bigint): bigint {
  if (n < 0n) throw new Error('negative');
  if (n < 2n) return n;
  let x = BigInt(Math.floor(Math.sqrt(Number(n))));
  // Newton's method from a float guess; converge, then correct to floor(sqrt(n)).
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x - 1n && y <= x + 1n) {
      x = y;
      break;
    }
    x = y;
  }
  while (x * x > n) x--;
  while ((x + 1n) * (x + 1n) <= n) x++;
  return x;
}

/** Division rounded half away from zero. */
function divRound(a: bigint, b: bigint): bigint {
  const neg = a < 0n !== b < 0n;
  const [x, y] = [a < 0n ? -a : a, b < 0n ? -b : b];
  const q = (x * 2n + y) / (y * 2n);
  return neg ? -q : q;
}

/** A fixed-point value (scaled by 10^40) as a decimal string with `places` places, truncated. */
function fixed(v: bigint, places: number): string {
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const s = abs.toString().padStart(Number(DIGITS) + 1, '0');
  const int = s.slice(0, s.length - Number(DIGITS));
  const frac = s.slice(s.length - Number(DIGITS)).slice(0, places);
  return `${neg ? '-' : ''}${int}.${frac}`;
}

interface Sums {
  n: bigint;
  s: bigint;
  ss: bigint;
}

/** N·Σr² − (Σr)²: N² times the variance, in quarters². Exact. */
const spread = (x: Sums) => x.n * x.ss - x.s * x.s;

function stats(x: Sums): Stats {
  const n = Number(x.n);
  const d = spread(x);
  // mean (marks) = s / (4n); sd (marks) = sqrt(d) / (4n)
  const mean = (x.s * SCALE) / (4n * x.n);
  const sd = isqrt(d * SCALE * SCALE) / (4n * x.n);
  return {
    n,
    sumQuarters: x.s.toString(),
    sumSqQuarters: x.ss.toString(),
    mean: fixed(mean, 12),
    sd: fixed(sd, 12),
    ...(d === 0n ? { sdZero: true } : {}),
  };
}

export function normalise(entries: readonly RawEntry[]): NormalisationResult {
  if (entries.length === 0) throw new Error('nothing to normalise');
  const byShift = new Map<string, Sums>();
  const all: Sums = { n: 0n, s: 0n, ss: 0n };
  for (const e of entries) {
    const r = BigInt(e.rawQuarters);
    const x = byShift.get(e.shiftId) ?? { n: 0n, s: 0n, ss: 0n };
    x.n++;
    x.s += r;
    x.ss += r * r;
    byShift.set(e.shiftId, x);
    all.n++;
    all.s += r;
    all.ss += r * r;
  }
  // In hundredths of a mark, with d = n·Σr² − s² for the shift and D the same for the whole exam (all exact):
  //   overall mean = 100·S/(4N), and (r − s/n)/(√d/n) · √D/(4N) = (n·r − s)·√(D·d) / (4N·d)
  // so normalised = (100·S·d + 100·(n·r − s)·√(D·d)) / (4N·d). One square root per shift, of an exact integer: when
  // D·d is a perfect square the value is rational and is rounded exactly (a true .xx5 tie rounds half-up); otherwise
  // it is irrational, cannot be a tie, and √(D·d) is taken to 40 places, far beyond the 2 that are kept.
  const D = spread(all);
  const roots = new Map(
    [...byShift].map(([k, x]) => {
      const dd = D * spread(x);
      const q = isqrt(dd);
      return [
        k,
        q * q === dd ? { root: q, scale: 1n } : { root: isqrt(dd * SCALE * SCALE), scale: SCALE },
      ];
    }),
  );
  const marks = entries.map((e): Normalised => {
    const x = byShift.get(e.shiftId)!;
    const d = spread(x);
    let value: bigint;
    if (d === 0n) {
      value = divRound(100n * all.s, 4n * all.n);
    } else {
      const { root, scale } = roots.get(e.shiftId)!;
      const z = (x.n * BigInt(e.rawQuarters) - x.s) * root;
      value = divRound(100n * (all.s * d * scale + z), 4n * all.n * d * scale);
    }
    return {
      id: e.id,
      shiftId: e.shiftId,
      rawQuarters: e.rawQuarters,
      normalisedHundredths: value,
    };
  });
  return {
    shiftStats: Object.fromEntries([...byShift].map(([k, x]) => [k, stats(x)])),
    overall: stats(all),
    marks,
  };
}

/** Hundredths as a decimal string: 3775 → "37.75", -5 → "-0.05". */
export function hundredthsToMarks(h: bigint | number): string {
  const v = BigInt(h);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  return `${neg ? '-' : ''}${abs / 100n}.${(abs % 100n).toString().padStart(2, '0')}`;
}

/** The result fingerprint: every (roll, shift, raw, normalised) line in roll order, plus the rule version. */
export function resultHash(
  rows: readonly {
    rollNo: string;
    shiftId: string;
    rawQuarters: number;
    normalisedHundredths: bigint | number;
  }[],
): Buffer {
  const h = createHash('sha256').update(`${NORMALISATION_RULE_VERSION}\n`);
  for (const r of [...rows].sort(
    (a, b) => a.shiftId.localeCompare(b.shiftId) || a.rollNo.localeCompare(b.rollNo),
  )) {
    h.update(
      `${r.shiftId},${r.rollNo},${r.rawQuarters},${hundredthsToMarks(r.normalisedHundredths)}\n`,
    );
  }
  return h.digest();
}
