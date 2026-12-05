/**
 * The demo exam's centres (SRS §2 scale: 30 districts, 450 centres, 3 shifts, 200 to 1,200 seats per centre-shift,
 * 30 ground-floor seats of which 10 scribe slots, D-03). Pure and seeded, so the catalog seed and the allocation
 * load test build the same centres.
 */

export interface DemoCatalogOptions {
  readonly examId: string;
  readonly seed?: number;
  readonly districts?: number;
  readonly centresPerDistrict?: number;
  /** Multiplies every seat count, for small test runs. Default 1. */
  readonly seatScale?: number;
}

export interface DemoShift {
  readonly id: string;
  readonly startsAt: string;
  readonly reportingAt: string;
  readonly gateClosesAt: string;
  readonly paperId: string;
}

export interface DemoCentre {
  readonly code: string;
  readonly districtCode: string;
  readonly name: string;
  readonly address: string;
  readonly shifts: readonly {
    readonly shiftId: string;
    readonly generalSeats: number;
    readonly groundFloorSeats: number;
    readonly scribeSlots: number;
  }[];
}

export interface DemoCatalog {
  readonly examId: string;
  readonly districts: readonly { readonly code: string; readonly name: string }[];
  /** District → ordered nearby districts. */
  readonly proximity: Readonly<Record<string, readonly string[]>>;
  readonly shifts: readonly DemoShift[];
  readonly centres: readonly DemoCentre[];
}

/** mulberry32: a small, fast, seedable PRNG. Deterministic across machines. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

/** Exam day 14 Feb 2027 (IST): S1 09:30, S2 13:00, S3 16:30; reporting 90 min before, gate closes 30 min before. */
function shiftAt(id: string, start: string, n: number): DemoShift {
  const startsAt = new Date(`2027-02-14T${start}:00+05:30`);
  const minus = (min: number) => new Date(startsAt.getTime() - min * 60_000).toISOString();
  return {
    id,
    startsAt: startsAt.toISOString(),
    reportingAt: minus(90),
    gateClosesAt: minus(30),
    paperId: `P${n}`,
  };
}

export function demoCatalog(options: DemoCatalogOptions): DemoCatalog {
  const random = prng(options.seed ?? 2026);
  const districtCount = options.districts ?? 30;
  const perDistrict = options.centresPerDistrict ?? 15;
  const scale = options.seatScale ?? 1;
  const districts = Array.from({ length: districtCount }, (_v, i) => ({
    code: `D${pad(i + 1)}`,
    name: `District ${i + 1}`,
  }));
  // Districts on a ring: the nearest two on each side, nearest first.
  const at = (i: number) => districts[(i + districtCount) % districtCount]!.code;
  const proximity: Record<string, string[]> = {};
  districts.forEach((d, i) => {
    proximity[d.code] = [...new Set([at(i + 1), at(i - 1), at(i + 2), at(i - 2)])].filter(
      (c) => c !== d.code,
    );
  });
  const shifts = [shiftAt('S1', '09:30', 1), shiftAt('S2', '13:00', 2), shiftAt('S3', '16:30', 3)];
  const centres: DemoCentre[] = [];
  districts.forEach((d, di) => {
    for (let c = 1; c <= perDistrict; c++) {
      const total = Math.max(1, Math.round((200 + Math.floor(random() * 1001)) * scale));
      const groundFloor = Math.min(total, Math.round(30 * scale));
      const scribe = Math.min(groundFloor, Math.round(10 * scale));
      centres.push({
        code: `C${pad(di + 1)}${pad(c)}`,
        districtCode: d.code,
        name: `Government School ${c}, ${d.name}`,
        address: `${c} School Road, ${d.name}`,
        shifts: shifts.map((s) => ({
          shiftId: s.id,
          generalSeats: total - groundFloor,
          groundFloorSeats: groundFloor,
          scribeSlots: scribe,
        })),
      });
    }
  });
  return { examId: options.examId, districts, proximity, shifts, centres };
}
