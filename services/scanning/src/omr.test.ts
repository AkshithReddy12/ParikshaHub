import { drawSheet, randomResponses } from '@ph/sim-hub';
import { describe, expect, it } from 'vitest';
import { CorruptImageError, QUESTIONS, readSheet } from './omr.js';

const spec = {
  examId: 'EXAM-2026',
  shiftId: 'S1',
  rollNo: 'R000000007',
  serial: '1',
  responses: randomResponses(7),
  width: 120,
  height: 80,
};
const expected = { rollNo: spec.rollNo, serial: spec.serial };

describe('reading a scanned sheet', () => {
  it('returns the 150 marked responses the scanner recorded', () => {
    const reading = readSheet(drawSheet(spec), expected);
    expect(reading).toEqual({ readable: true, responses: spec.responses });
    expect(reading.responses).toHaveLength(QUESTIONS);
    expect(new Set(reading.responses.map((r) => /^(?:|[A-D]+|\?)$/.test(r)))).toEqual(
      new Set([true]),
    );
  });

  it('keeps a sheet without recognition data, or for another roll number, as not machine-readable', () => {
    expect(readSheet(drawSheet({ ...spec, unreadable: true }), expected)).toMatchObject({
      readable: false,
      reason: 'NO_OMR_DATA',
    });
    const other = readSheet(drawSheet(spec), { ...expected, rollNo: 'R000000008' });
    expect(other).toMatchObject({ readable: false, reason: 'ROLL_MISMATCH' });
    expect(other.responses).toEqual(Array.from({ length: QUESTIONS }, () => '?'));
  });

  it('refuses a corrupt image: not a PNG, truncated, a flipped byte', () => {
    const good = drawSheet(spec);
    const flipped = Buffer.from(good);
    flipped[good.length - 40] = flipped[good.length - 40]! ^ 0xff;
    for (const bad of [Buffer.from('%PDF-1.4'), good.subarray(0, good.length / 2), flipped]) {
      expect(() => readSheet(bad, expected)).toThrow(CorruptImageError);
    }
  });

  it('draws the same bytes for the same sheet, and different bytes for a rescan', () => {
    expect(drawSheet(spec).equals(drawSheet(spec))).toBe(true);
    expect(drawSheet(spec).equals(drawSheet({ ...spec, scan: 2 }))).toBe(false);
  });
});
