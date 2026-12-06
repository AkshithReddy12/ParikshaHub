import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';

/**
 * The base allocation run as a pure function (ADR-008, FR-ALLOC-002): the same snapshot and algorithm version give
 * the same assignments, byte for byte (FR-ALLOC-005). Nothing here reads a clock, a database or a random source.
 */

export const ALGORITHM_VERSION = 'base-1';
/** The exception resolution run (a delta run, FR-ALLOC-009): see `resolveExceptions`. */
export const RESOLVE_VERSION = 'resolve-1';
/** The relocation run after a cancellation (a delta run, FR-ALLOC-008): see `relocate`. */
export const RELOCATE_VERSION = 'relocate-1';

export type SeatKind = 'GENERAL' | 'GROUND_FLOOR' | 'SCRIBE';
export type ExceptionReason = 'NO_ACCESSIBLE_SEAT' | 'NO_SEAT_IN_RANGE';

export interface SnapshotCandidate {
  readonly candidateId: string;
  readonly applicationId: string;
  /** Original submission time, epoch milliseconds. */
  readonly submittedAt: number;
  /** Preferences 1, 2, 3 (district codes). */
  readonly prefs: readonly string[];
  readonly groundFloor: boolean;
  readonly scribe: boolean;
  /** Relocation snapshots only: the cancelled seat the candidate is moved from. */
  readonly from?: { readonly districtCode: string; readonly shiftId: string };
}

export interface SnapshotCentreShift {
  readonly id: string;
  readonly districtCode: string;
  readonly centreCode: string;
  readonly shiftId: string;
  readonly generalSeats: number;
  readonly groundFloorSeats: number;
  readonly scribeSlots: number;
  /**
   * Resolution snapshots only: ground-floor seats released to general capacity by the base run. While a released seat
   * is still unused, a resolution run may take it back for an accessibility candidate.
   */
  readonly releasedGroundFloor?: number;
}

/**
 * The frozen input of a run (FR-ALLOC-001). Active centre-shifts only. In a base snapshot the seat numbers are the
 * capacities; in a resolution snapshot they are the seats still free, and the candidates are the unplaced ones.
 */
export interface Snapshot {
  readonly examId: string;
  readonly algorithmVersion: string;
  readonly proximityVersion: number;
  /** District → ordered nearby districts. */
  readonly proximity: Readonly<Record<string, readonly string[]>>;
  readonly centreShifts: readonly SnapshotCentreShift[];
  readonly candidates: readonly SnapshotCandidate[];
}

export interface Placement {
  readonly candidateId: string;
  readonly centreShiftId: string | null;
  readonly seatKind: SeatKind | null;
  readonly reason: ExceptionReason | null;
  /**
   * 1–3: the preference that got the seat; 4: a nearby district; 0: no seat. A resolution run counts on: 3 + its
   * distance in proximity hops from the candidate's preferences.
   */
  readonly rank: number;
  /** Resolution runs: the ground-floor seat was one the base run had released to general capacity. */
  readonly fromReleased?: boolean;
}

export interface RunSummary {
  readonly candidates: number;
  readonly accessibilityCandidates: number;
  readonly allocated: number;
  readonly byRank: { pref1: number; pref2: number; pref3: number; nearby: number };
  readonly bySeatKind: Record<SeatKind, number>;
  readonly exceptions: Record<ExceptionReason, number>;
  readonly seats: { general: number; groundFloor: number; scribe: number };
  /** Ground-floor seats unused after pass 1 and given to general candidates (D-03). */
  readonly releasedGroundFloor: number;
  /** Resolution runs: seats by distance in proximity hops ("1", "2", …) beyond the preferences. */
  readonly byDistance?: Record<string, number>;
  /** Resolution runs: released ground-floor seats taken back for accessibility candidates. */
  readonly reclaimedGroundFloor?: number;
  /** Relocation runs: seats by D-16 step. */
  readonly byStep?: {
    sameShiftSameDistrict: number;
    otherShiftSameDistrict: number;
    otherPreference: number;
    nearby: number;
  };
}

export interface AllocationResult {
  /** Pass 1 (accessibility) candidates in sorted order, then pass 2; one entry per candidate. */
  readonly placements: readonly Placement[];
  /** How many placements belong to pass 1 (ground-floor seats are released after them). */
  readonly pass1Count: number;
  /** sha256 over the algorithm version and every placement, in order (FR-ALLOC-005). */
  readonly resultHash: Buffer;
  readonly summary: RunSummary;
}

/** Allocation order (FR-ALLOC-002 step 1): original submission time, then application id. */
export function compareCandidates(a: SnapshotCandidate, b: SnapshotCandidate): number {
  if (a.submittedAt !== b.submittedAt) return a.submittedAt < b.submittedAt ? -1 : 1;
  if (a.applicationId === b.applicationId) return 0;
  return a.applicationId < b.applicationId ? -1 : 1;
}

/** Centre-code order, then shift order (FR-ALLOC-002 step 2). Code-unit comparison, never locale-dependent. */
function compareCentreShifts(a: SnapshotCentreShift, b: SnapshotCentreShift): number {
  if (a.centreCode !== b.centreCode) return a.centreCode < b.centreCode ? -1 : 1;
  if (a.shiftId !== b.shiftId) return a.shiftId < b.shiftId ? -1 : 1;
  return 0;
}

export function allocate(snapshot: Snapshot): AllocationResult {
  if (snapshot.algorithmVersion !== ALGORITHM_VERSION) {
    throw new Error(
      `snapshot is for algorithm ${snapshot.algorithmVersion}, not ${ALGORITHM_VERSION}`,
    );
  }
  // Centre-shifts per district, in search order; free seats per centre-shift.
  const shifts = [...snapshot.centreShifts].sort(compareCentreShifts);
  const districtIndex = new Map<string, number>();
  const byDistrict: number[][] = [];
  for (let i = 0; i < shifts.length; i++) {
    const code = shifts[i]!.districtCode;
    let d = districtIndex.get(code);
    if (d === undefined) {
      d = byDistrict.length;
      districtIndex.set(code, d);
      byDistrict.push([]);
    }
    byDistrict[d]!.push(i);
  }
  const gfFree = Int32Array.from(shifts, (s) => s.groundFloorSeats);
  const scribeFree = Int32Array.from(shifts, (s) => s.scribeSlots);
  const generalFree = new Int32Array(shifts.length);
  // First centre-shift in each district that may still have a seat of each kind. Free seats only ever go down, so
  // these only move forward: the whole run is linear in candidates plus centre-shifts.
  const gfNext = new Int32Array(byDistrict.length);
  const scribeNext = new Int32Array(byDistrict.length);
  const generalNext = new Int32Array(byDistrict.length);

  // Search order per preference list: preferences 1, 2, 3, then the nearby districts of each, without repeats.
  const searchCache = new Map<string, { d: number; rank: number }[]>();
  const searchOrder = (prefs: readonly string[]) => {
    const key = prefs.join('\u0000');
    let order = searchCache.get(key);
    if (!order) {
      order = [];
      const seen = new Set<string>();
      const add = (code: string, rank: number) => {
        if (seen.has(code)) return;
        seen.add(code);
        const d = districtIndex.get(code);
        if (d !== undefined) order!.push({ d, rank });
      };
      prefs.forEach((p, i) => add(p, i + 1));
      for (const p of prefs) for (const near of snapshot.proximity[p] ?? []) add(near, 4);
      searchCache.set(key, order);
    }
    return order;
  };

  const sorted = [...snapshot.candidates].sort(compareCandidates);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i - 1]!.candidateId === sorted[i]!.candidateId) {
      throw new Error(`candidate ${sorted[i]!.candidateId} appears twice in the snapshot`);
    }
  }
  const accessible = sorted.filter((c) => c.groundFloor || c.scribe);
  const general = sorted.filter((c) => !(c.groundFloor || c.scribe));
  const placements: Placement[] = [];

  // Pass 1: ground-floor seats (with a scribe slot when needed), across all districts in search order.
  for (const c of accessible) {
    let placed: Placement | undefined;
    for (const { d, rank } of searchOrder(c.prefs)) {
      const list = byDistrict[d]!;
      if (c.scribe) {
        let p = scribeNext[d]!;
        while (p < list.length && !(gfFree[list[p]!]! > 0 && scribeFree[list[p]!]! > 0)) p++;
        scribeNext[d] = p;
        if (p === list.length) continue;
        const s = list[p]!;
        gfFree[s] = gfFree[s]! - 1;
        scribeFree[s] = scribeFree[s]! - 1;
        placed = {
          candidateId: c.candidateId,
          centreShiftId: shifts[s]!.id,
          seatKind: 'SCRIBE',
          reason: null,
          rank,
        };
      } else {
        let p = gfNext[d]!;
        while (p < list.length && gfFree[list[p]!]! === 0) p++;
        gfNext[d] = p;
        if (p === list.length) continue;
        const s = list[p]!;
        gfFree[s] = gfFree[s]! - 1;
        placed = {
          candidateId: c.candidateId,
          centreShiftId: shifts[s]!.id,
          seatKind: 'GROUND_FLOOR',
          reason: null,
          rank,
        };
      }
      break;
    }
    placements.push(
      placed ?? {
        candidateId: c.candidateId,
        centreShiftId: null,
        seatKind: null,
        reason: 'NO_ACCESSIBLE_SEAT',
        rank: 0,
      },
    );
  }
  const pass1Count = placements.length;

  // Step 3: unused ground-floor seats become general seats.
  let released = 0;
  for (let s = 0; s < shifts.length; s++) {
    generalFree[s] = shifts[s]!.generalSeats + gfFree[s]!;
    released += gfFree[s]!;
  }

  // Pass 2: everyone else, general seats, same search.
  for (const c of general) {
    let placed: Placement | undefined;
    for (const { d, rank } of searchOrder(c.prefs)) {
      const list = byDistrict[d]!;
      let p = generalNext[d]!;
      while (p < list.length && generalFree[list[p]!]! === 0) p++;
      generalNext[d] = p;
      if (p === list.length) continue;
      const s = list[p]!;
      generalFree[s] = generalFree[s]! - 1;
      placed = {
        candidateId: c.candidateId,
        centreShiftId: shifts[s]!.id,
        seatKind: 'GENERAL',
        reason: null,
        rank,
      };
      break;
    }
    placements.push(
      placed ?? {
        candidateId: c.candidateId,
        centreShiftId: null,
        seatKind: null,
        reason: 'NO_SEAT_IN_RANGE',
        rank: 0,
      },
    );
  }

  return {
    placements,
    pass1Count,
    resultHash: hashPlacements(placements),
    summary: summarise(snapshot, placements, accessible.length, released),
  };
}

/** The run's algorithm for its snapshot: the base run or the exception resolution run. */
export function compute(snapshot: Snapshot): AllocationResult {
  if (snapshot.algorithmVersion === RESOLVE_VERSION) return resolveExceptions(snapshot);
  if (snapshot.algorithmVersion === RELOCATE_VERSION) return relocate(snapshot);
  return allocate(snapshot);
}

/**
 * The exception resolution run (FR-ALLOC-009), a delta run over the seats left free by the finalised runs. The
 * unplaced candidates, in base sort order and accessibility candidates first, each take the first free seat of the
 * kind they need in the nearest district: their preferences, then districts one proximity hop away, then two, and so
 * on (breadth-first over the proximity policy, in policy order), then any district the policy does not reach, in
 * code order. Within a district, centre-code then shift order, as in the base run. Pure and deterministic like
 * `allocate`; a candidate stays unplaced only when no district has a free seat of the kind they need.
 */
export function resolveExceptions(snapshot: Snapshot): AllocationResult {
  if (snapshot.algorithmVersion !== RESOLVE_VERSION) {
    throw new Error(
      `snapshot is for algorithm ${snapshot.algorithmVersion}, not ${RESOLVE_VERSION}`,
    );
  }
  const shifts = [...snapshot.centreShifts].sort(compareCentreShifts);
  const districtIndex = new Map<string, number>();
  const byDistrict: number[][] = [];
  for (let i = 0; i < shifts.length; i++) {
    const code = shifts[i]!.districtCode;
    let d = districtIndex.get(code);
    if (d === undefined) {
      d = byDistrict.length;
      districtIndex.set(code, d);
      byDistrict.push([]);
    }
    byDistrict[d]!.push(i);
  }
  const allDistricts = [...districtIndex.keys()].sort();
  const generalFree = Int32Array.from(shifts, (s) => s.generalSeats);
  const gfFree = Int32Array.from(shifts, (s) => s.groundFloorSeats);
  const scribeFree = Int32Array.from(shifts, (s) => s.scribeSlots);
  const releasedLeft = Int32Array.from(shifts, (s) => s.releasedGroundFloor ?? 0);
  // A ground-floor seat: an unreleased one, or a released one that general candidates have not used yet.
  const gfAvailable = (s: number) =>
    gfFree[s]! > 0 || Math.min(releasedLeft[s]!, generalFree[s]!) > 0;
  const gfNext = new Int32Array(byDistrict.length);
  const scribeNext = new Int32Array(byDistrict.length);
  const generalNext = new Int32Array(byDistrict.length);

  const searchCache = new Map<string, { d: number; rank: number }[]>();
  const searchOrder = (prefs: readonly string[]) => {
    const key = prefs.join('\u0000');
    let order = searchCache.get(key);
    if (order) return order;
    order = [];
    const seen = new Set<string>();
    let level: string[] = [];
    for (const p of prefs) {
      if (seen.has(p)) continue;
      seen.add(p);
      level.push(p);
    }
    let distance = 0;
    while (level.length) {
      level.forEach((code, i) => {
        const d = districtIndex.get(code);
        if (d !== undefined) order.push({ d, rank: distance === 0 ? i + 1 : 3 + distance });
      });
      const next: string[] = [];
      for (const code of level) {
        for (const near of snapshot.proximity[code] ?? []) {
          if (seen.has(near)) continue;
          seen.add(near);
          next.push(near);
        }
      }
      level = next;
      distance++;
    }
    for (const code of allDistricts) {
      if (!seen.has(code)) order.push({ d: districtIndex.get(code)!, rank: 3 + distance });
    }
    searchCache.set(key, order);
    return order;
  };

  const sorted = [...snapshot.candidates].sort(compareCandidates);
  const accessible = sorted.filter((c) => c.groundFloor || c.scribe);
  const general = sorted.filter((c) => !(c.groundFloor || c.scribe));
  const placements: Placement[] = [];
  let reclaimed = 0;
  const takeGroundFloor = (s: number): boolean => {
    if (gfFree[s]! > 0) {
      gfFree[s] = gfFree[s]! - 1;
      return false;
    }
    releasedLeft[s] = releasedLeft[s]! - 1;
    generalFree[s] = generalFree[s]! - 1;
    reclaimed++;
    return true;
  };

  for (const c of accessible) {
    let placed: Placement | undefined;
    for (const { d, rank } of searchOrder(c.prefs)) {
      const list = byDistrict[d]!;
      const next = c.scribe ? scribeNext : gfNext;
      let p = next[d]!;
      while (
        p < list.length &&
        !(gfAvailable(list[p]!) && (!c.scribe || scribeFree[list[p]!]! > 0))
      )
        p++;
      next[d] = p;
      if (p === list.length) continue;
      const s = list[p]!;
      if (c.scribe) scribeFree[s] = scribeFree[s]! - 1;
      const fromReleased = takeGroundFloor(s);
      placed = {
        candidateId: c.candidateId,
        centreShiftId: shifts[s]!.id,
        seatKind: c.scribe ? 'SCRIBE' : 'GROUND_FLOOR',
        reason: null,
        rank,
        ...(fromReleased ? { fromReleased } : {}),
      };
      break;
    }
    placements.push(
      placed ?? {
        candidateId: c.candidateId,
        centreShiftId: null,
        seatKind: null,
        reason: 'NO_ACCESSIBLE_SEAT',
        rank: 0,
      },
    );
  }
  const pass1Count = placements.length;

  for (const c of general) {
    let placed: Placement | undefined;
    for (const { d, rank } of searchOrder(c.prefs)) {
      const list = byDistrict[d]!;
      let p = generalNext[d]!;
      while (p < list.length && generalFree[list[p]!]! === 0) p++;
      generalNext[d] = p;
      if (p === list.length) continue;
      const s = list[p]!;
      generalFree[s] = generalFree[s]! - 1;
      placed = {
        candidateId: c.candidateId,
        centreShiftId: shifts[s]!.id,
        seatKind: 'GENERAL',
        reason: null,
        rank,
      };
      break;
    }
    placements.push(
      placed ?? {
        candidateId: c.candidateId,
        centreShiftId: null,
        seatKind: null,
        reason: 'NO_SEAT_IN_RANGE',
        rank: 0,
      },
    );
  }

  const byDistance: Record<string, number> = {};
  for (const p of placements) {
    if (p.rank >= 4) byDistance[p.rank - 3] = (byDistance[p.rank - 3] ?? 0) + 1;
  }
  return {
    placements,
    pass1Count,
    resultHash: hashPlacements(placements, RESOLVE_VERSION),
    summary: {
      ...summarise(snapshot, placements, accessible.length, 0),
      byDistance,
      reclaimedGroundFloor: reclaimed,
    },
  };
}

/**
 * The relocation run after a cancellation (FR-ALLOC-008, D-16), a delta run over the seats still free. Its candidates
 * are exactly those whose seat was in a cancelled centre-shift, in base sort order, accessibility candidates first.
 * Each takes the first free seat of the kind they need, searching: (1) the same shift in the district of the
 * cancelled centre, (2) the other shifts in that district, (3) their other preferences in order, (4) districts one
 * proximity hop away, then two, and so on, then any district the policy does not reach, in code order. Within a
 * district, centre-code then shift order. No one else is in the snapshot, so no one else can move. Pure and
 * deterministic like `allocate`. A candidate stays unplaced only when no district has a free seat of the kind they
 * need. Linear in candidates times centre-shifts, which is fine for a cancellation (hundreds to a few thousand).
 */
export function relocate(snapshot: Snapshot): AllocationResult {
  if (snapshot.algorithmVersion !== RELOCATE_VERSION) {
    throw new Error(
      `snapshot is for algorithm ${snapshot.algorithmVersion}, not ${RELOCATE_VERSION}`,
    );
  }
  const shifts = [...snapshot.centreShifts].sort(compareCentreShifts);
  const byDistrict = new Map<string, number[]>();
  shifts.forEach((s, i) => {
    const list = byDistrict.get(s.districtCode) ?? [];
    list.push(i);
    byDistrict.set(s.districtCode, list);
  });
  const allDistricts = [...byDistrict.keys()].sort();
  const generalFree = Int32Array.from(shifts, (s) => s.generalSeats);
  const gfFree = Int32Array.from(shifts, (s) => s.groundFloorSeats);
  const scribeFree = Int32Array.from(shifts, (s) => s.scribeSlots);
  const releasedLeft = Int32Array.from(shifts, (s) => s.releasedGroundFloor ?? 0);
  const gfAvailable = (s: number) =>
    gfFree[s]! > 0 || Math.min(releasedLeft[s]!, generalFree[s]!) > 0;
  let reclaimed = 0;
  const takeGroundFloor = (s: number): boolean => {
    if (gfFree[s]! > 0) {
      gfFree[s] = gfFree[s]! - 1;
      return false;
    }
    releasedLeft[s] = releasedLeft[s]! - 1;
    generalFree[s] = generalFree[s]! - 1;
    reclaimed++;
    return true;
  };

  /** D-16 search steps for a candidate: [district, shift filter, rank]. Rank 1–3 are the steps, 4+ the hops + 3. */
  type Step = { district: string; shift?: string; notShift?: string; rank: number };
  const steps = (c: SnapshotCandidate): Step[] => {
    const from = c.from;
    if (!from) throw new Error(`candidate ${c.candidateId} has no cancelled seat to move from`);
    const out: Step[] = [
      { district: from.districtCode, shift: from.shiftId, rank: 1 },
      { district: from.districtCode, notShift: from.shiftId, rank: 2 },
    ];
    const seen = new Set<string>([from.districtCode]);
    for (const p of c.prefs) {
      if (seen.has(p)) continue;
      seen.add(p);
      out.push({ district: p, rank: 3 });
    }
    let level = [from.districtCode, ...c.prefs.filter((p) => p !== from.districtCode)];
    let distance = 1;
    for (;;) {
      const next: string[] = [];
      for (const code of level) {
        for (const near of snapshot.proximity[code] ?? []) {
          if (seen.has(near)) continue;
          seen.add(near);
          next.push(near);
        }
      }
      if (next.length === 0) break;
      for (const d of next) out.push({ district: d, rank: 3 + distance });
      level = next;
      distance++;
    }
    for (const d of allDistricts) if (!seen.has(d)) out.push({ district: d, rank: 3 + distance });
    return out;
  };
  const find = (c: SnapshotCandidate, fits: (s: number) => boolean) => {
    for (const step of steps(c)) {
      for (const s of byDistrict.get(step.district) ?? []) {
        const id = shifts[s]!.shiftId;
        if (step.shift !== undefined && id !== step.shift) continue;
        if (step.notShift !== undefined && id === step.notShift) continue;
        if (fits(s)) return { s, rank: step.rank };
      }
    }
    return undefined;
  };

  const sorted = [...snapshot.candidates].sort(compareCandidates);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i - 1]!.candidateId === sorted[i]!.candidateId) {
      throw new Error(`candidate ${sorted[i]!.candidateId} appears twice in the snapshot`);
    }
  }
  const accessible = sorted.filter((c) => c.groundFloor || c.scribe);
  const general = sorted.filter((c) => !(c.groundFloor || c.scribe));
  const placements: Placement[] = [];
  for (const c of accessible) {
    const hit = find(c, (s) => gfAvailable(s) && (!c.scribe || scribeFree[s]! > 0));
    if (!hit) {
      placements.push({
        candidateId: c.candidateId,
        centreShiftId: null,
        seatKind: null,
        reason: 'NO_ACCESSIBLE_SEAT',
        rank: 0,
      });
      continue;
    }
    if (c.scribe) scribeFree[hit.s] = scribeFree[hit.s]! - 1;
    const fromReleased = takeGroundFloor(hit.s);
    placements.push({
      candidateId: c.candidateId,
      centreShiftId: shifts[hit.s]!.id,
      seatKind: c.scribe ? 'SCRIBE' : 'GROUND_FLOOR',
      reason: null,
      rank: hit.rank,
      ...(fromReleased ? { fromReleased } : {}),
    });
  }
  const pass1Count = placements.length;
  for (const c of general) {
    const hit = find(c, (s) => generalFree[s]! > 0);
    if (!hit) {
      placements.push({
        candidateId: c.candidateId,
        centreShiftId: null,
        seatKind: null,
        reason: 'NO_SEAT_IN_RANGE',
        rank: 0,
      });
      continue;
    }
    generalFree[hit.s] = generalFree[hit.s]! - 1;
    placements.push({
      candidateId: c.candidateId,
      centreShiftId: shifts[hit.s]!.id,
      seatKind: 'GENERAL',
      reason: null,
      rank: hit.rank,
    });
  }

  const byStep = {
    sameShiftSameDistrict: 0,
    otherShiftSameDistrict: 0,
    otherPreference: 0,
    nearby: 0,
  };
  const byDistance: Record<string, number> = {};
  for (const p of placements) {
    if (p.rank === 1) byStep.sameShiftSameDistrict++;
    else if (p.rank === 2) byStep.otherShiftSameDistrict++;
    else if (p.rank === 3) byStep.otherPreference++;
    else if (p.rank >= 4) {
      byStep.nearby++;
      byDistance[p.rank - 3] = (byDistance[p.rank - 3] ?? 0) + 1;
    }
  }
  return {
    placements,
    pass1Count,
    resultHash: hashPlacements(placements, RELOCATE_VERSION),
    summary: {
      ...summarise(snapshot, placements, accessible.length, 0),
      byStep,
      byDistance,
      reclaimedGroundFloor: reclaimed,
    },
  };
}

export function hashPlacements(
  placements: readonly Placement[],
  algorithmVersion = ALGORITHM_VERSION,
): Buffer {
  const hash = createHash('sha256').update(`${algorithmVersion}\n`);
  let batch = '';
  for (const p of placements) {
    batch += `${p.candidateId},${p.centreShiftId ?? ''},${p.seatKind ?? p.reason}${p.fromReleased ? ',R' : ''}\n`;
    if (batch.length > 1 << 16) {
      hash.update(batch);
      batch = '';
    }
  }
  return hash.update(batch).digest();
}

function summarise(
  snapshot: Snapshot,
  placements: readonly Placement[],
  accessibilityCandidates: number,
  releasedGroundFloor: number,
): RunSummary {
  const byRank = { pref1: 0, pref2: 0, pref3: 0, nearby: 0 };
  const bySeatKind: Record<SeatKind, number> = { GENERAL: 0, GROUND_FLOOR: 0, SCRIBE: 0 };
  const exceptions: Record<ExceptionReason, number> = {
    NO_ACCESSIBLE_SEAT: 0,
    NO_SEAT_IN_RANGE: 0,
  };
  for (const p of placements) {
    if (p.reason) {
      exceptions[p.reason]++;
      continue;
    }
    bySeatKind[p.seatKind!]++;
    if (p.rank === 1) byRank.pref1++;
    else if (p.rank === 2) byRank.pref2++;
    else if (p.rank === 3) byRank.pref3++;
    else byRank.nearby++;
  }
  const seats = { general: 0, groundFloor: 0, scribe: 0 };
  for (const s of snapshot.centreShifts) {
    seats.general += s.generalSeats;
    seats.groundFloor += s.groundFloorSeats;
    seats.scribe += s.scribeSlots;
  }
  return {
    candidates: placements.length,
    accessibilityCandidates,
    allocated: placements.length - exceptions.NO_ACCESSIBLE_SEAT - exceptions.NO_SEAT_IN_RANGE,
    byRank,
    bySeatKind,
    exceptions,
    seats,
    releasedGroundFloor,
  };
}

// ------------------------------------------------------------------ Canonical snapshot encoding

/**
 * Canonical bytes of a snapshot: a header line (sorted centre-shifts and proximity), then one line per candidate in
 * allocation order. The same input in any order gives the same bytes, so its sha256 identifies the input.
 */
export function encodeSnapshot(snapshot: Snapshot): { gzipped: Buffer; hash: Buffer } {
  const proximity: Record<string, readonly string[]> = {};
  for (const key of Object.keys(snapshot.proximity).sort())
    proximity[key] = snapshot.proximity[key]!;
  const header = JSON.stringify({
    format: 1,
    examId: snapshot.examId,
    algorithmVersion: snapshot.algorithmVersion,
    proximityVersion: snapshot.proximityVersion,
    proximity,
    centreShifts: [...snapshot.centreShifts]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((s) => [
        s.id,
        s.districtCode,
        s.centreCode,
        s.shiftId,
        s.generalSeats,
        s.groundFloorSeats,
        s.scribeSlots,
        ...(s.releasedGroundFloor === undefined ? [] : [s.releasedGroundFloor]),
      ]),
  });
  // Hashed and compressed a megabyte at a time (concatenated gzip members), so the 9 lakh snapshot never sits in
  // memory uncompressed.
  const hash = createHash('sha256');
  const gzipped: Buffer[] = [];
  const flush = (text: string) => {
    const bytes = Buffer.from(text);
    hash.update(bytes);
    gzipped.push(gzipSync(bytes));
  };
  let batch = `${header}
`;
  for (const c of [...snapshot.candidates].sort(compareCandidates)) {
    const line: unknown[] = [
      c.candidateId,
      c.applicationId,
      c.submittedAt,
      c.prefs,
      c.groundFloor ? 1 : 0,
      c.scribe ? 1 : 0,
    ];
    if (c.from) line.push(c.from.districtCode, c.from.shiftId);
    batch += `${JSON.stringify(line)}
`;
    if (batch.length > 1 << 20) {
      flush(batch);
      batch = '';
    }
  }
  flush(batch);
  return { gzipped: Buffer.concat(gzipped), hash: hash.digest() };
}

type HeaderShift = [string, string, string, string, number, number, number, number?];
type CandidateLine = [string, string, number, string[], number, number, string?, string?];

/** Reads a snapshot written by `encodeSnapshot`; refuses bytes whose sha256 is not `expectedHash`. */
export function decodeSnapshot(gzipped: Buffer, expectedHash: Buffer): Snapshot {
  const bytes = gunzipSync(gzipped);
  const hash = createHash('sha256').update(bytes).digest();
  if (!hash.equals(expectedHash)) throw new Error('snapshot bytes do not match the recorded hash');
  // Line by line from the buffer: never one string of the whole snapshot.
  const lineEnd = (from: number) => {
    const end = bytes.indexOf(0x0a, from);
    return end === -1 ? bytes.length : end;
  };
  const firstBreak = lineEnd(0);
  const header = JSON.parse(bytes.toString('utf8', 0, firstBreak)) as {
    format: number;
    examId: string;
    algorithmVersion: string;
    proximityVersion: number;
    proximity: Record<string, string[]>;
    centreShifts: HeaderShift[];
  };
  if (header.format !== 1) throw new Error(`unknown snapshot format ${header.format}`);
  const prefsCache = new Map<string, string[]>();
  const candidates: SnapshotCandidate[] = [];
  let start = firstBreak + 1;
  while (start < bytes.length) {
    const end = lineEnd(start);
    const [
      candidateId,
      applicationId,
      submittedAt,
      prefs,
      groundFloor,
      scribe,
      fromDistrict,
      fromShift,
    ] = JSON.parse(bytes.toString('utf8', start, end)) as CandidateLine;
    candidates.push({
      candidateId,
      applicationId,
      submittedAt,
      prefs: internPrefs(prefsCache, prefs),
      groundFloor: groundFloor === 1,
      scribe: scribe === 1,
      ...(fromDistrict !== undefined && fromShift !== undefined
        ? { from: { districtCode: fromDistrict, shiftId: fromShift } }
        : {}),
    });
    start = end + 1;
  }
  return {
    examId: header.examId,
    algorithmVersion: header.algorithmVersion,
    proximityVersion: header.proximityVersion,
    proximity: header.proximity,
    centreShifts: header.centreShifts.map(
      ([
        id,
        districtCode,
        centreCode,
        shiftId,
        generalSeats,
        groundFloorSeats,
        scribeSlots,
        releasedGroundFloor,
      ]) => ({
        id,
        districtCode,
        centreCode,
        shiftId,
        generalSeats,
        groundFloorSeats,
        scribeSlots,
        ...(releasedGroundFloor === undefined ? {} : { releasedGroundFloor }),
      }),
    ),
    candidates,
  };
}

/** One shared array per distinct preference list (a few thousand at most), instead of one per candidate. */
export function internPrefs(cache: Map<string, string[]>, prefs: string[]): string[] {
  const key = prefs.join(',');
  const known = cache.get(key);
  if (known) return known;
  cache.set(key, prefs);
  return prefs;
}
