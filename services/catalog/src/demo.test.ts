import { describe, expect, it } from 'vitest';
import { demoCatalog } from './demo.js';

describe('demo catalog', () => {
  it('matches the brief: 30 districts, 450 centres, 3 shifts, 200 to 1,200 seats, 30 ground floor of which 10 scribe', () => {
    const c = demoCatalog({ examId: 'E' });
    expect(c.districts).toHaveLength(30);
    expect(c.centres).toHaveLength(450);
    expect(c.shifts.map((s) => s.id)).toEqual(['S1', 'S2', 'S3']);
    const totals = c.centres.flatMap((x) =>
      x.shifts.map((s) => s.generalSeats + s.groundFloorSeats),
    );
    expect(Math.min(...totals)).toBeGreaterThanOrEqual(200);
    expect(Math.max(...totals)).toBeLessThanOrEqual(1_200);
    // About 450 × 700 × 3 ≈ 9.45 lakh seats (SRS §2).
    const seats = totals.reduce((a, b) => a + b, 0);
    expect(seats).toBeGreaterThan(900_000);
    expect(seats).toBeLessThan(1_000_000);
    expect(
      c.centres.every((x) =>
        x.shifts.every((s) => s.groundFloorSeats === 30 && s.scribeSlots === 10),
      ),
    ).toBe(true);
    expect(c.proximity.D01).toEqual(['D02', 'D30', 'D03', 'D29']);
  });

  it('is the same for the same seed', () => {
    expect(demoCatalog({ examId: 'E', seed: 5 })).toEqual(demoCatalog({ examId: 'E', seed: 5 }));
    expect(demoCatalog({ examId: 'E', seed: 5 })).not.toEqual(
      demoCatalog({ examId: 'E', seed: 6 }),
    );
  });
});
