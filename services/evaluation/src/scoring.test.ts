import { describe, expect, it } from 'vitest';
import { hundredthsToMarks, normalise, resultHash } from './normalise.js';
import {
  QUESTIONS,
  changedQuestions,
  keyHash,
  outcomeOf,
  quartersToMarks,
  scoreSheet,
  type KeyQuestion,
} from './scoring.js';

const single = (a: string): KeyQuestion => ({ accepted: [a], dropped: false });
const key = (overrides: Record<number, KeyQuestion> = {}): KeyQuestion[] =>
  Array.from({ length: QUESTIONS }, (_v, i) => overrides[i + 1] ?? single('A'));

describe('raw marks (SRS 5.5)', () => {
  it('gives +1 correct, -0.25 wrong, 0 blank, and treats an unreadable mark as blank', () => {
    const k = key({ 2: single('B') });
    expect(outcomeOf('A', k[0]!)).toBe('C');
    expect(outcomeOf('C', k[0]!)).toBe('W');
    expect(outcomeOf('', k[0]!)).toBe('B');
    expect(outcomeOf('?', k[0]!)).toBe('U');
    const responses = Array.from({ length: QUESTIONS }, (_v, i) =>
      i < 100 ? 'A' : i < 120 ? 'B' : i < 140 ? '' : '?',
    );
    // 100 correct, 20 wrong, 30 blank (10 of them unreadable)
    const s = scoreSheet(
      responses,
      k.map((q, i) => (i === 1 ? single('A') : q)),
    );
    expect(s).toMatchObject({ correct: 100, wrong: 20, blank: 30, droppedAwarded: 0 });
    expect(s.rawQuarters).toBe(400 - 20);
    expect(quartersToMarks(s.rawQuarters)).toBe('95.00');
    expect(quartersToMarks(151)).toBe('37.75');
    expect(quartersToMarks(-3)).toBe('-0.75');
  });

  it('scores several bubbles as correct only when the key accepts every one, and any accepted option alone', () => {
    const both: KeyQuestion = { accepted: ['B', 'D'], dropped: false };
    expect(outcomeOf('B', both)).toBe('C');
    expect(outcomeOf('D', both)).toBe('C');
    expect(outcomeOf('BD', both)).toBe('C');
    expect(outcomeOf('AB', both)).toBe('W');
    expect(outcomeOf('AB', single('A'))).toBe('W');
  });

  it('gives +1 for a dropped question whatever was marked', () => {
    const dropped: KeyQuestion = { accepted: [], dropped: true };
    for (const m of ['', 'A', 'AB', '?']) expect(outcomeOf(m, dropped)).toBe('D');
  });

  it('finds exactly the changed questions between two keys, and fingerprints key content', () => {
    const from = key();
    const to = key({
      7: single('B'),
      8: { accepted: ['A', 'C'], dropped: false },
      9: { accepted: [], dropped: true },
    });
    expect(changedQuestions(from, to).map((c) => c.q)).toEqual([7, 8, 9]);
    expect(changedQuestions(from, key())).toEqual([]);
    expect(keyHash(from).equals(keyHash(key()))).toBe(true);
    expect(keyHash(from).equals(keyHash(to))).toBe(false);
  });
});

describe('normalisation (FR-SCORE-008)', () => {
  const q = (marks: number) => marks * 4;

  it('applies the formula with population statistics and rounds only the result', () => {
    // A: 10, 20 (mean 15, sd 5); B: 0, 40 (mean 20, sd 20); overall mean 17.5, sd sqrt(218.75) = 14.79019…
    const r = normalise([
      { id: 'a1', shiftId: 'A', rawQuarters: q(10) },
      { id: 'a2', shiftId: 'A', rawQuarters: q(20) },
      { id: 'b1', shiftId: 'B', rawQuarters: q(0) },
      { id: 'b2', shiftId: 'B', rawQuarters: q(40) },
    ]);
    expect(r.shiftStats.A).toMatchObject({ n: 2, mean: '15.000000000000', sd: '5.000000000000' });
    expect(r.shiftStats.B).toMatchObject({ n: 2, mean: '20.000000000000', sd: '20.000000000000' });
    expect(r.overall).toMatchObject({ n: 4, mean: '17.500000000000', sd: '14.790199457749' });
    expect(
      Object.fromEntries(r.marks.map((m) => [m.id, hundredthsToMarks(m.normalisedHundredths)])),
    ).toEqual({ a1: '2.71', a2: '32.29', b1: '2.71', b2: '32.29' });
  });

  it('gives the overall mean to a shift whose SD is 0, rounding a tie away from zero', () => {
    const up = normalise([
      { id: 'x', shiftId: 'X', rawQuarters: 0 },
      { id: 'y', shiftId: 'Y', rawQuarters: 1 },
    ]);
    expect(up.shiftStats.X!.sdZero).toBe(true);
    expect(up.marks.map((m) => hundredthsToMarks(m.normalisedHundredths))).toEqual([
      '0.13',
      '0.13',
    ]);
    const down = normalise([
      { id: 'x', shiftId: 'X', rawQuarters: -1 },
      { id: 'y', shiftId: 'Y', rawQuarters: 0 },
    ]);
    expect(down.marks.map((m) => hundredthsToMarks(m.normalisedHundredths))).toEqual([
      '-0.13',
      '-0.13',
    ]);
  });

  it('rounds a value exactly on a tie half-up when the square roots are rational (review case b0)', () => {
    // d_B = 192, D = 2700: D·d_B = 720², so √(D/d_B) = 3.75 exactly and b0 is exactly 0.125.
    const entries = [
      ...[12, -7, 9, 12].map((rawQuarters, i) => ({ id: `a${i}`, shiftId: 'A', rawQuarters })),
      ...[0, 0, 8, 0].map((rawQuarters, i) => ({ id: `b${i}`, shiftId: 'B', rawQuarters })),
    ];
    const r = normalise(entries);
    expect(hundredthsToMarks(r.marks.find((m) => m.id === 'b0')!.normalisedHundredths)).toBe(
      '0.13',
    );
  });

  it('matches exact rational arithmetic on every population whose roots are rational', () => {
    const spread = (xs: bigint[]) => {
      const n = BigInt(xs.length);
      const s = xs.reduce((a, b) => a + b, 0n);
      return { n, s, d: n * xs.reduce((a, b) => a + b * b, 0n) - s * s };
    };
    const sqrtExact = (v: bigint) => {
      const r = BigInt(Math.round(Math.sqrt(Number(v))));
      return r * r === v ? r : undefined;
    };
    /** Reference: the value as a fraction num/den of hundredths, rounded half away from zero. */
    const roundHalfUp = (num: bigint, den: bigint) => {
      const neg = num < 0n !== den < 0n;
      const [a, b] = [num < 0n ? -num : num, den < 0n ? -den : den];
      const whole = a / b;
      const rem = a - whole * b;
      const q = 2n * rem >= b ? whole + 1n : whole;
      return neg ? -q : q;
    };
    let seed = 11;
    const rand = (k: number) => (seed = (seed * 1103515245 + 12345) % 2 ** 31) % k;
    let checked = 0;
    for (let trial = 0; trial < 40_000 && checked < 200; trial++) {
      const shifts = {
        A: Array.from({ length: 2 + rand(4) }, () => BigInt(rand(13) - 4)),
        B: Array.from({ length: 2 + rand(4) }, () => BigInt(rand(13) - 4)),
      };
      const all = spread([...shifts.A, ...shifts.B]);
      const stats = { A: spread(shifts.A), B: spread(shifts.B) };
      if (stats.A.d === 0n || stats.B.d === 0n) continue;
      const roots = { A: sqrtExact(all.d * stats.A.d), B: sqrtExact(all.d * stats.B.d) };
      if (roots.A === undefined || roots.B === undefined) continue;
      checked++;
      const entries = (['A', 'B'] as const).flatMap((k) =>
        shifts[k].map((r, i) => ({ id: `${k}${i}`, shiftId: k, rawQuarters: Number(r) })),
      );
      const got = new Map(normalise(entries).marks.map((m) => [m.id, m.normalisedHundredths]));
      for (const k of ['A', 'B'] as const) {
        const { n, s, d } = stats[k];
        shifts[k].forEach((r, i) => {
          const num = 100n * (all.s * d + (n * r - s) * roots[k]!);
          const den = 4n * all.n * d;
          expect(got.get(`${k}${i}`)).toBe(roundHalfUp(num, den));
        });
      }
    }
    expect(checked).toBeGreaterThanOrEqual(50);
  });

  it('agrees with floating point to the cent on random shifts, and hashes the same result the same way', () => {
    let seed = 7;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const entries = Array.from({ length: 600 }, (_v, i) => ({
      id: `m${i}`,
      shiftId: `S${(i % 3) + 1}`,
      rawQuarters: Math.floor(rand() * 600) - 100 + (i % 3) * 40,
    }));
    const r = normalise(entries);
    const pop = (xs: number[]) => {
      const m = xs.reduce((a, b) => a + b, 0) / xs.length;
      return { m, sd: Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length) };
    };
    const all = pop(entries.map((e) => e.rawQuarters / 4));
    for (const m of r.marks) {
      const s = pop(entries.filter((e) => e.shiftId === m.shiftId).map((e) => e.rawQuarters / 4));
      const expected = ((m.rawQuarters / 4 - s.m) / s.sd) * all.sd + all.m;
      expect(Math.abs(Number(m.normalisedHundredths) / 100 - expected)).toBeLessThanOrEqual(
        0.005 + 1e-9,
      );
    }
    const rows = r.marks.map((m) => ({ ...m, rollNo: m.id }));
    expect(resultHash(rows).equals(resultHash([...rows].reverse()))).toBe(true);
    expect(resultHash(rows).equals(resultHash(rows.slice(1)))).toBe(false);
  });
});
