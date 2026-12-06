import { gunzipSync, gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  ALGORITHM_VERSION,
  RELOCATE_VERSION,
  RESOLVE_VERSION,
  allocate,
  compute,
  decodeSnapshot,
  encodeSnapshot,
  relocate,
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

describe('relocate (FR-ALLOC-008, D-16)', () => {
  const moved = (prefs: string[], from: string, extra: Partial<SnapshotCandidate> = {}) => {
    const [districtCode, shiftId] = from.split('/') as [string, string];
    return candidate(prefs, { from: { districtCode, shiftId }, ...extra });
  };
  const relocation = (
    centreShifts: SnapshotCentreShift[],
    candidates: SnapshotCandidate[],
    proximity: Record<string, string[]> = {},
  ): Snapshot => ({
    ...snapshot(centreShifts, candidates, proximity),
    algorithmVersion: RELOCATE_VERSION,
  });

  it('tries the same shift in the district, other shifts there, other preferences, then nearby districts', () => {
    // Cancelled: a centre in D1, shift S2. Free seats: one in D1/S2, one in D1/S1, one in D2 (pref 2), one in D9.
    const a = moved(['D1', 'D2', 'D3'], 'D1/S2');
    const b = moved(['D1', 'D2', 'D3'], 'D1/S2');
    const c = moved(['D1', 'D2', 'D3'], 'D1/S2');
    const d = moved(['D1', 'D2', 'D3'], 'D1/S2');
    const e = moved(['D1', 'D2', 'D3'], 'D1/S2');
    const result = relocate(
      relocation(
        [cs('C1:S1', 'D1', 1), cs('C2:S2', 'D1', 1), cs('C5:S3', 'D2', 1), cs('C9:S1', 'D9', 1)],
        [e, d, c, b, a],
        { D3: ['D9'] },
      ),
    );
    expect(result.placements.map((p) => [p.candidateId, p.centreShiftId, p.rank])).toEqual([
      [a.candidateId, 'C2:S2', 1],
      [b.candidateId, 'C1:S1', 2],
      [c.candidateId, 'C5:S3', 3],
      [d.candidateId, 'C9:S1', 4],
      [e.candidateId, null, 0],
    ]);
    expect(result.summary.byStep).toEqual({
      sameShiftSameDistrict: 1,
      otherShiftSameDistrict: 1,
      otherPreference: 1,
      nearby: 1,
    });
    expect(result.summary.exceptions.NO_SEAT_IN_RANGE).toBe(1);
  });

  it('places accessibility candidates first, on ground-floor seats, even when they submitted later', () => {
    const general = moved(['D1', 'D2', 'D3'], 'D1/S1');
    const scribe = moved(['D1', 'D2', 'D3'], 'D1/S1', { groundFloor: true, scribe: true });
    const result = relocate(
      relocation([cs('C2:S1', 'D1', 0, 1, 1), cs('C3:S1', 'D1', 1)], [general, scribe]),
    );
    expect(result.pass1Count).toBe(1);
    expect(result.placements).toEqual([
      expect.objectContaining({
        candidateId: scribe.candidateId,
        centreShiftId: 'C2:S1',
        seatKind: 'SCRIBE',
      }),
      expect.objectContaining({
        candidateId: general.candidateId,
        centreShiftId: 'C3:S1',
        seatKind: 'GENERAL',
      }),
    ]);
  });

  it('is deterministic: the same input in any order gives the same result and hash, also after encoding', () => {
    const rand = prng(7);
    const districts = ['D1', 'D2', 'D3', 'D4'];
    const centreShifts = districts.flatMap((d, i) =>
      ['S1', 'S2'].map((sh) => cs(`C${i}:${sh}`, d, Math.floor(rand() * 4), 2, 1)),
    );
    const candidates = Array.from({ length: 30 }, () =>
      moved([...districts].sort(() => rand() - 0.5).slice(0, 3), 'D1/S1', {
        groundFloor: rand() < 0.2,
      }),
    );
    const snap = relocation(centreShifts, candidates, { D1: ['D4'] });
    const first = relocate(snap);
    const again = relocate({ ...snap, candidates: [...candidates].reverse() });
    expect(again.resultHash.equals(first.resultHash)).toBe(true);
    const { gzipped, hash } = encodeSnapshot(snap);
    const decoded = decodeSnapshot(gzipped, hash);
    expect(decoded.candidates.every((c) => c.from?.districtCode === 'D1')).toBe(true);
    expect(compute(decoded).resultHash.equals(first.resultHash)).toBe(true);
    // Never more seats than free.
    const used = new Map<string, number>();
    for (const p of first.placements) {
      if (p.centreShiftId) used.set(p.centreShiftId, (used.get(p.centreShiftId) ?? 0) + 1);
    }
    for (const s of centreShifts) {
      expect(used.get(s.id) ?? 0).toBeLessThanOrEqual(s.generalSeats + s.groundFloorSeats);
    }
  });

  it('refuses a candidate with no cancelled seat, and a snapshot for another algorithm', () => {
    expect(() =>
      relocate(relocation([cs('C1:S1', 'D1', 1)], [candidate(['D1', 'D2', 'D3'])])),
    ).toThrow(/no cancelled seat/);
    expect(() => relocate(snapshot([], []))).toThrow(/not relocate-1/);
  });
});
