import { describe, expect, it } from 'vitest';
import { MAX_SAMPLE, parseSampleArgs, sampleFiles, sampleKey } from './sample.js';

describe('sample sheets for the hub screen', () => {
  it('reads its flags and refuses more than a small sample', () => {
    expect(parseSampleArgs([])).toMatchObject({ count: 20, shiftId: 'S1', examId: 'EXAM-2026' });
    expect(
      parseSampleArgs(['--', '--count', '5', '--rolls', 'R00000003', '--corrupt', '2,3']),
    ).toMatchObject({ count: 5, rolls: ['R00000003'], corrupt: [1, 2] });
    expect(() => parseSampleArgs(['--count', String(MAX_SAMPLE + 1)])).toThrow(/1 to 30/);
    expect(() => parseSampleArgs(['--count', '900000'])).toThrow(/1 to 30/);
    expect(() => parseSampleArgs(['--cuont', '5'])).toThrow(/unknown flag/);
    expect(() => parseSampleArgs(['--count', '2', '--corrupt', '3'])).toThrow(/1 to 2/);
    expect(() => parseSampleArgs(['--rolls', '../x'])).toThrow(/not a roll number/);
  });

  it('writes one PNG per roll number, cuts the corrupt ones, and adds the answer key', () => {
    const o = parseSampleArgs(['--count', '3', '--rolls', 'R00000003', '--corrupt', '3']);
    const files = sampleFiles(o);
    expect(files.map((f) => f.name)).toEqual([
      'R00000003.png',
      'R900000002.png',
      'R900000003.png',
      'answer-key-S1.txt',
    ]);
    expect(files[0]!.bytes.subarray(1, 4).toString()).toBe('PNG');
    expect(files[2]!.bytes.length).toBe(1_500);
    expect(sampleFiles(o)[1]!.bytes.equals(files[1]!.bytes)).toBe(true);
    const key = sampleKey(1).trim().split(/\s+/);
    expect(key).toHaveLength(150);
    expect(key.every((k) => /^[ABCD]$/.test(k))).toBe(true);
  });
});
