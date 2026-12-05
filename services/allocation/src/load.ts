import type pg from 'pg';

/**
 * Load data for allocation at the brief's scale (9 lakh candidates): eligible candidates written straight into the
 * allocation projection, as if their ApplicationSubmitted and FeePaid events had arrived. Seeded, so the same options
 * always give the same candidates. Local and test use only.
 */

/** mulberry32 (same as the catalog's demo generator). */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const hex8 = (random: () => number) =>
  Math.floor(random() * 0x100000000)
    .toString(16)
    .padStart(8, '0');

/** A version-4-shaped UUID from the seeded generator. */
function uuidFrom(random: () => number): string {
  const h = hex8(random) + hex8(random) + hex8(random) + hex8(random);
  const variant = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export interface LoadCandidate {
  readonly candidateId: string;
  readonly applicationId: string;
  readonly submittedAt: Date;
  readonly prefs: readonly [string, string, string];
  readonly groundFloor: boolean;
  readonly scribe: boolean;
}

export interface CandidateLoadOptions {
  readonly examId: string;
  readonly candidates: number;
  readonly seed?: number;
  /** Share needing a ground-floor seat (scribe included). Default 3%. */
  readonly groundFloorRate?: number;
  /** Share needing a scribe (always also ground floor). Default 1%. */
  readonly scribeRate?: number;
  /** Districts with their seats, the demand weights. */
  readonly districts: readonly { readonly code: string; readonly seats: number }[];
  readonly proximity: Readonly<Record<string, readonly string[]>>;
}

/**
 * Candidates whose first preferences lean towards the first fifth of the districts (the cities), so popular districts
 * overflow and the nearby-district fallback is normal, as at 95% utilisation in the brief. About one in ten share a
 * submission millisecond with the one before, so the application-id tie-break is exercised.
 */
export function generateCandidates(options: CandidateLoadOptions): LoadCandidate[] {
  const random = prng(options.seed ?? 42);
  const codes = options.districts.map((d) => d.code);
  if (codes.length < 3) throw new Error('need at least three districts');
  const cities = Math.max(1, Math.floor(codes.length / 5));
  const weights = options.districts.map((d, i) => d.seats * (i < cities ? 1.6 : 0.85));
  const cumulative: number[] = [];
  weights.reduce((sum, w, i) => (cumulative[i] = sum + w), 0);
  const total = cumulative.at(-1)!;
  const pick = () => {
    const x = random() * total;
    let lo = 0;
    let hi = cumulative.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cumulative[mid]! > x) hi = mid;
      else lo = mid + 1;
    }
    return codes[lo]!;
  };
  const gfRate = options.groundFloorRate ?? 0.03;
  const scribeRate = options.scribeRate ?? 0.01;
  let at = Date.parse('2026-11-01T00:00:00Z');
  const out: LoadCandidate[] = [];
  for (let i = 0; i < options.candidates; i++) {
    const first = pick();
    const chosen = new Set([first]);
    const nearby = options.proximity[first] ?? [];
    let second =
      random() < 0.6 && nearby.length ? nearby[Math.floor(random() * nearby.length)]! : pick();
    while (chosen.has(second)) second = pick();
    chosen.add(second);
    let third = pick();
    while (chosen.has(third)) third = pick();
    const roll = random();
    if (random() > 0.1) at += 1 + Math.floor(random() * 3000);
    out.push({
      candidateId: uuidFrom(random),
      applicationId: uuidFrom(random),
      submittedAt: new Date(at),
      prefs: [first, second, third],
      groundFloor: roll < gfRate,
      scribe: roll < scribeRate,
    });
  }
  return out;
}

const BATCH = 10_000;

/** Writes candidates (fee settled) into `alloc_candidate`, in the order given. */
export async function insertCandidates(
  pool: pg.Pool,
  examId: string,
  candidates: readonly LoadCandidate[],
): Promise<void> {
  for (let i = 0; i < candidates.length; i += BATCH) {
    const batch = candidates.slice(i, i + BATCH);
    await pool.query(
      `INSERT INTO alloc_candidate
         (candidate_id, application_id, exam_id, submitted_at, district_prefs, needs_ground_floor, needs_scribe, fee_settled)
       SELECT u.c, u.a, $1, u.t, ARRAY[u.p1, u.p2, u.p3], u.gf, u.sc, true
         FROM unnest($2::uuid[], $3::uuid[], $4::timestamptz[], $5::text[], $6::text[], $7::text[], $8::bool[], $9::bool[])
           AS u(c, a, t, p1, p2, p3, gf, sc)`,
      [
        examId,
        batch.map((c) => c.candidateId),
        batch.map((c) => c.applicationId),
        batch.map((c) => c.submittedAt.toISOString()),
        batch.map((c) => c.prefs[0]),
        batch.map((c) => c.prefs[1]),
        batch.map((c) => c.prefs[2]),
        batch.map((c) => c.groundFloor || c.scribe),
        batch.map((c) => c.scribe),
      ],
    );
  }
}

/** Districts and their seats, and the latest proximity policy, as allocation has projected them. */
export async function readDemand(
  pool: pg.Pool,
  examId: string,
): Promise<Pick<CandidateLoadOptions, 'districts' | 'proximity'>> {
  const districts = await pool.query<{ code: string; seats: number }>(
    `SELECT district_code AS code, sum(cap_general + cap_ground_floor)::int AS seats
       FROM seat_counter WHERE exam_id = $1 AND status = 'ACTIVE'
      GROUP BY district_code ORDER BY district_code`,
    [examId],
  );
  const policy = await pool.query<{ district_code: string; nearby: string[] }>(
    `SELECT district_code, nearby FROM alloc_proximity
      WHERE version = (SELECT max(version) FROM alloc_proximity)`,
  );
  return {
    districts: districts.rows,
    proximity: Object.fromEntries(policy.rows.map((r) => [r.district_code, r.nearby])),
  };
}

/** The shape of the catalog's demo centres; capacity written straight into the projection (tests, load runs). */
export interface CapacityInput {
  readonly examId: string;
  readonly proximity: Readonly<Record<string, readonly string[]>>;
  readonly centres: readonly {
    readonly code: string;
    readonly districtCode: string;
    readonly shifts: readonly {
      readonly shiftId: string;
      readonly generalSeats: number;
      readonly groundFloorSeats: number;
      readonly scribeSlots: number;
    }[];
  }[];
}

export async function insertCapacity(pool: pg.Pool, input: CapacityInput): Promise<void> {
  const rows = input.centres.flatMap((c) =>
    c.shifts.map((s) => ({ id: `${c.code}:${s.shiftId}`, c, s })),
  );
  await pool.query(
    `INSERT INTO seat_counter
       (centre_shift_id, exam_id, district_code, centre_code, shift_id, status, cap_general, cap_ground_floor, cap_scribe, config_version)
     SELECT u.id, $1, u.d, u.c, u.s, 'ACTIVE', u.g, u.gf, u.sc, 1
       FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::int[], $7::int[], $8::int[])
         AS u(id, d, c, s, g, gf, sc)`,
    [
      input.examId,
      rows.map((r) => r.id),
      rows.map((r) => r.c.districtCode),
      rows.map((r) => r.c.code),
      rows.map((r) => r.s.shiftId),
      rows.map((r) => r.s.generalSeats),
      rows.map((r) => r.s.groundFloorSeats),
      rows.map((r) => r.s.scribeSlots),
    ],
  );
  const entries = Object.entries(input.proximity);
  if (entries.length) {
    await pool.query(
      `INSERT INTO alloc_proximity (version, district_code, nearby)
       SELECT 1, u.d, string_to_array(u.n, ',') FROM unnest($1::text[], $2::text[]) AS u(d, n)
       ON CONFLICT DO NOTHING`,
      [entries.map(([d]) => d), entries.map(([, n]) => n.join(','))],
    );
  }
}
