import { gunzipSync, gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  ALGORITHM_VERSION,
  RESOLVE_VERSION,
  allocate,
  decodeSnapshot,
  encodeSnapshot,
  resolveExceptions,
  type Snapshot,
  type SnapshotCandidate,
  type SnapshotCentreShift,
} from './allocate.js';

const cs = (
  id: string,
  districtCode: string,
  generalSeats: number,
  groundFloorSeats = 0,
  scribeSlots = 0,
): SnapshotCentreShift => {
  const [centreCode, shiftId] = id.split(':') as [string, string];
  return { id, districtCode, centreCode, shiftId, generalSeats, groundFloorSeats, scribeSlots };
};

let n = 0;
const candidate = (prefs: string[], extra: Partial<SnapshotCandidate> = {}): SnapshotCandidate => {
  n++;
  const id = `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  return {
    candidateId: id,
    applicationId: id.replace('00000000', 'aaaaaaaa'),
    submittedAt: 1_000 * n,
    prefs,
    groundFloor: false,
    scribe: false,
    ...extra,
  };
};

const snapshot = (
  centreShifts: SnapshotCentreShift[],
  candidates: SnapshotCandidate[],
  proximity: Record<string, string[]> = {},
): Snapshot => ({
  examId: 'EXAM-T',
  algorithmVersion: ALGORITHM_VERSION,
  proximityVersion: 1,
  proximity,
  centreShifts,
  candidates,
});

/** Seeded generator for the property checks. */
function prng(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const placementOf = (result: ReturnType<typeof allocate>, c: SnapshotCandidate) =>
  result.placements.find((p) => p.candidateId === c.candidateId)!;

describe('allocate (FR-ALLOC-002)', () => {
  it('seats accessibility candidates first, even when they applied last (pass 1)', () => {
    const general = [candidate(['A', 'B', 'C']), candidate(['A', 'B', 'C'])];
    const scribe = candidate(['A', 'B', 'C'], { groundFloor: true, scribe: true });
    const result = allocate(snapshot([cs('CA1:S1', 'A', 1, 1, 1)], [...general, scribe]));
    expect(placementOf(result, scribe)).toMatchObject({
      centreShiftId: 'CA1:S1',
      seatKind: 'SCRIBE',
      rank: 1,
    });
    // The one general seat goes to the earliest general candidate; the other has nowhere to go.
    expect(placementOf(result, general[0]!)).toMatchObject({ seatKind: 'GENERAL' });
    expect(placementOf(result, general[1]!)).toMatchObject({
      centreShiftId: null,
      reason: 'NO_SEAT_IN_RANGE',
    });
    expect(result.pass1Count).toBe(1);
  });

  it('needs a scribe slot for a scribe candidate and a ground-floor seat for the rest', () => {
    const shifts = [cs('CA1:S1', 'A', 0, 2, 0), cs('CA2:S1', 'A', 0, 1, 1)];
    const scribe = candidate(['A', 'B', 'C'], { groundFloor: true, scribe: true });
    const gf = candidate(['A', 'B', 'C'], { groundFloor: true });
    const result = allocate(snapshot(shifts, [scribe, gf]));
    // CA1 comes first in code order but has no scribe slot.
    expect(placementOf(result, scribe)).toMatchObject({
      centreShiftId: 'CA2:S1',
      seatKind: 'SCRIBE',
    });
    expect(placementOf(result, gf)).toMatchObject({
      centreShiftId: 'CA1:S1',
      seatKind: 'GROUND_FLOOR',
    });
  });

  it('lists an accessibility candidate with no accessible seat in range as NO_ACCESSIBLE_SEAT', () => {
    const c = candidate(['A', 'B', 'C'], { groundFloor: true });
    const result = allocate(
      snapshot([cs('CA1:S1', 'A', 50, 0, 0), cs('CZ1:S1', 'Z', 0, 5, 5)], [c]),
    );
    expect(placementOf(result, c)).toMatchObject({
      centreShiftId: null,
      reason: 'NO_ACCESSIBLE_SEAT',
      rank: 0,
    });
  });

  it('releases unused ground-floor seats to general candidates (D-03 step 3)', () => {
    const [a, b] = [candidate(['A', 'B', 'C']), candidate(['A', 'B', 'C'])];
    const result = allocate(snapshot([cs('CA1:S1', 'A', 1, 1, 1)], [a, b]));
    expect(result.placements.every((p) => p.seatKind === 'GENERAL')).toBe(true);
    expect(result.summary.releasedGroundFloor).toBe(1);
  });

  it('searches preferences 1, 2, 3, then nearby districts; centres in code order, shifts in shift order', () => {
    const shifts = [
      cs('CB2:S1', 'B', 1),
      cs('CB1:S2', 'B', 1),
      cs('CB1:S1', 'B', 1),
      cs('CD1:S1', 'D', 1),
    ];
    const people = Array.from({ length: 5 }, () => candidate(['A', 'C', 'B']));
    const result = allocate(snapshot(shifts, people, { A: ['D'], C: [] }));
    expect(people.map((p) => placementOf(result, p).centreShiftId)).toEqual([
      'CB1:S1',
      'CB1:S2',
      'CB2:S1',
      'CD1:S1',
      null,
    ]);
    expect(people.map((p) => placementOf(result, p).rank)).toEqual([3, 3, 3, 4, 0]);
  });

  it('orders by submission time, then application id', () => {
    const late = candidate(['A', 'B', 'C'], { submittedAt: 5 });
    const tieB = { ...candidate(['A', 'B', 'C'], { submittedAt: 1 }), applicationId: 'b' };
    const tieA = { ...candidate(['A', 'B', 'C'], { submittedAt: 1 }), applicationId: 'a' };
    const result = allocate(snapshot([cs('CA1:S1', 'A', 2)], [late, tieB, tieA]));
    expect(placementOf(result, tieA).seatKind).toBe('GENERAL');
    expect(placementOf(result, tieB).seatKind).toBe('GENERAL');
    expect(placementOf(result, late).reason).toBe('NO_SEAT_IN_RANGE');
  });

  it('gives the same placements and result hash for the same input in any order (FR-ALLOC-005)', () => {
    const random = prng(7);
    const districts = ['A', 'B', 'C', 'D'];
    const shifts = districts.flatMap((d) =>
      [1, 2].flatMap((c) => ['S1', 'S2'].map((s) => cs(`C${d}${c}:${s}`, d, 3, 2, 1))),
    );
    const people = Array.from({ length: 120 }, () => {
      const roll = random();
      return candidate([...districts].sort(() => random() - 0.5).slice(0, 3), {
        groundFloor: roll < 0.15,
        scribe: roll < 0.05,
        submittedAt: Math.floor(random() * 50),
      });
    });
    const proximity = { A: ['B'], B: ['C'], C: ['D'], D: ['A'] };
    const first = allocate(snapshot(shifts, people, proximity));
    const shuffled = allocate(
      snapshot(
        [...shifts].reverse(),
        [...people].sort(() => random() - 0.5),
        proximity,
      ),
    );
    expect(shuffled.resultHash.equals(first.resultHash)).toBe(true);
    expect(shuffled.placements).toEqual(first.placements);
  });

  it('never exceeds a capacity and seats every accessibility need on the ground floor (random inputs)', () => {
    for (let seed = 1; seed <= 25; seed++) {
      const random = prng(seed);
      const districts = ['A', 'B', 'C', 'D', 'E'];
      const shifts = districts.flatMap((d) =>
        [1, 2, 3].map((c) => {
          const gf = Math.floor(random() * 4);
          return cs(
            `C${d}${c}:S1`,
            d,
            Math.floor(random() * 8),
            gf,
            Math.floor(random() * (gf + 1)),
          );
        }),
      );
      const people = Array.from({ length: 150 }, () => {
        const roll = random();
        return candidate([...districts].sort(() => random() - 0.5).slice(0, 3), {
          groundFloor: roll < 0.2,
          scribe: roll < 0.07,
        });
      });
      const result = allocate(snapshot(shifts, people, { A: ['B', 'C'], D: ['E'] }));
      expect(result.placements).toHaveLength(people.length);
      expect(new Set(result.placements.map((p) => p.candidateId)).size).toBe(people.length);
      for (const s of shifts) {
        const here = result.placements.filter((p) => p.centreShiftId === s.id);
        const gfUsed = here.filter((p) => p.seatKind !== 'GENERAL').length;
        const scribeUsed = here.filter((p) => p.seatKind === 'SCRIBE').length;
        const generalUsed = here.filter((p) => p.seatKind === 'GENERAL').length;
        expect(scribeUsed).toBeLessThanOrEqual(s.scribeSlots);
        expect(gfUsed).toBeLessThanOrEqual(s.groundFloorSeats);
        expect(generalUsed).toBeLessThanOrEqual(s.generalSeats + s.groundFloorSeats - gfUsed);
      }
      for (const c of people) {
        const p = placementOf(result, c);
        if (c.scribe) expect([null, 'SCRIBE']).toContain(p.seatKind);
        else if (c.groundFloor) expect([null, 'GROUND_FLOOR']).toContain(p.seatKind);
        else expect([null, 'GENERAL']).toContain(p.seatKind);
        if (p.seatKind === null) {
          expect(p.reason).toBe(c.groundFloor ? 'NO_ACCESSIBLE_SEAT' : 'NO_SEAT_IN_RANGE');
        }
      }
    }
  });

  it('refuses a snapshot built for another algorithm version', () => {
    expect(() => allocate({ ...snapshot([], []), algorithmVersion: 'base-0' })).toThrow(
      /algorithm/,
    );
  });
});

describe('snapshot encoding (FR-ALLOC-001)', () => {
  const input = snapshot(
    [cs('CB1:S1', 'B', 3, 1, 1), cs('CA1:S1', 'A', 2)],
    [candidate(['A', 'B', 'C'], { groundFloor: true }), candidate(['B', 'A', 'C'])],
    { B: ['A'], A: ['B'] },
  );

  it('has one hash for one input, whatever the order, and decodes to the same allocation', () => {
    const a = encodeSnapshot(input);
    const b = encodeSnapshot({
      ...input,
      centreShifts: [...input.centreShifts].reverse(),
      candidates: [...input.candidates].reverse(),
    });
    expect(a.hash.equals(b.hash)).toBe(true);
    const decoded = decodeSnapshot(a.gzipped, a.hash);
    expect(allocate(decoded).resultHash.equals(allocate(input).resultHash)).toBe(true);
  });

  it('refuses bytes that do not match the recorded hash', () => {
    const { gzipped, hash } = encodeSnapshot(input);
    const bytes = gunzipSync(gzipped);
    const tampered = Buffer.from(
      bytes.toString('utf8').replace('"CA1:S1","A","CA1","S1",2', '"CA1:S1","A","CA1","S1",9'),
    );
    expect(() => decodeSnapshot(gzipSync(tampered), hash)).toThrow(/hash/);
  });
});

describe('resolveExceptions (FR-ALLOC-009)', () => {
  // A ring of six districts, each next to the two beside it.
  const ring = ['A', 'B', 'C', 'D', 'E', 'F'];
  const proximity = Object.fromEntries(
    ring.map((d, i) => [d, [ring[(i + 1) % 6]!, ring[(i + 5) % 6]!]]),
  );
  const resolution = (
    centreShifts: SnapshotCentreShift[],
    candidates: SnapshotCandidate[],
  ): Snapshot => ({
    ...snapshot(centreShifts, candidates, proximity),
    algorithmVersion: RESOLVE_VERSION,
  });

  it('seats each candidate in the nearest district with a free seat, in base order', () => {
    // Free seats only two and three hops from A.
    const seats = [cs('C3:S1', 'C', 1), cs('C4:S1', 'D', 5)];
    const first = candidate(['A']);
    const second = candidate(['A']);
    const result = resolveExceptions(resolution(seats, [second, first]));
    expect(placementOf(result, first)).toMatchObject({ centreShiftId: 'C3:S1', rank: 5 }); // 2 hops
    expect(placementOf(result, second)).toMatchObject({ centreShiftId: 'C4:S1', rank: 6 }); // 3 hops
    expect(result.summary.byDistance).toEqual({ 2: 1, 3: 1 });
  });

  it('reaches districts the proximity policy does not, rather than leave a candidate unplaced', () => {
    const result = resolveExceptions(
      resolution([cs('Z9:S1', 'Z', 1)], [candidate(['A']), candidate(['A'])]),
    );
    expect(result.summary.allocated).toBe(1);
    expect(result.summary.exceptions.NO_SEAT_IN_RANGE).toBe(1);
  });

  it('takes back a released ground-floor seat for an accessibility candidate, never more than are unused', () => {
    // One unreleased ground-floor seat, two released ones of which one is still free as a general seat.
    const shift: SnapshotCentreShift = { ...cs('C1:S1', 'A', 1, 1, 1), releasedGroundFloor: 2 };
    const [s1, s2, s3] = [
      candidate(['A'], { groundFloor: true, scribe: true }),
      candidate(['A'], { groundFloor: true }),
      candidate(['A'], { groundFloor: true }),
    ];
    const general = candidate(['A']);
    const result = resolveExceptions(resolution([shift], [s1, s2, s3, general]));
    expect(placementOf(result, s1)).toMatchObject({ seatKind: 'SCRIBE' });
    expect(placementOf(result, s1).fromReleased).toBeUndefined();
    expect(placementOf(result, s2)).toMatchObject({ seatKind: 'GROUND_FLOOR', fromReleased: true });
    expect(placementOf(result, s3).reason).toBe('NO_ACCESSIBLE_SEAT');
    // The general seat went back to the ground floor, so the general candidate has none.
    expect(placementOf(result, general).reason).toBe('NO_SEAT_IN_RANGE');
    expect(result.summary.reclaimedGroundFloor).toBe(1);
  });

  it('gives the same result and hash for the same input in any order, and never exceeds a free seat', () => {
    const random = prng(7);
    const seats = ring.flatMap((d) =>
      [1, 2].map((k) => ({
        ...cs(`${d}${k}:S1`, d, Math.floor(random() * 6), Math.floor(random() * 3), 1),
        releasedGroundFloor: Math.floor(random() * 3),
      })),
    );
    const people = Array.from({ length: 60 }, () =>
      candidate([ring[Math.floor(random() * 6)]!], {
        groundFloor: random() < 0.2,
        scribe: random() < 0.05,
      }),
    ).map((c) => (c.scribe ? { ...c, groundFloor: true } : c));
    const a = resolveExceptions(resolution(seats, people));
    const b = resolveExceptions(resolution([...seats].reverse(), [...people].reverse()));
    expect(b.resultHash.equals(a.resultHash)).toBe(true);
    expect(b.placements).toEqual(a.placements);
    const encoded = encodeSnapshot(resolution(seats, people));
    expect(resolveExceptions(decodeSnapshot(encoded.gzipped, encoded.hash)).resultHash).toEqual(
      a.resultHash,
    );
    for (const s of seats) {
      const mine = a.placements.filter((p) => p.centreShiftId === s.id);
      const general = mine.filter((p) => p.seatKind === 'GENERAL').length;
      const reclaimed = mine.filter((p) => p.fromReleased).length;
      const groundFloor = mine.filter((p) => p.seatKind !== 'GENERAL' && !p.fromReleased).length;
      expect(groundFloor).toBeLessThanOrEqual(s.groundFloorSeats);
      expect(reclaimed).toBeLessThanOrEqual(s.releasedGroundFloor);
      expect(general + reclaimed).toBeLessThanOrEqual(s.generalSeats);
      expect(mine.filter((p) => p.seatKind === 'SCRIBE').length).toBeLessThanOrEqual(1);
    }
    // Free seats left over means nobody of that kind is unplaced.
    const generalLeft = seats.reduce(
      (sum, s) =>
        sum +
        s.generalSeats -
        a.placements.filter(
          (p) => p.centreShiftId === s.id && (p.seatKind === 'GENERAL' || p.fromReleased),
        ).length,
      0,
    );
    if (generalLeft > 0) expect(a.summary.exceptions.NO_SEAT_IN_RANGE).toBe(0);
  });
});
