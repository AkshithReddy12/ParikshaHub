import {
  HttpError,
  createHttpApp,
  idempotent,
  jsonBody,
  requireIdempotencyKey,
  requireIdentity,
  type Clock,
  type HealthRegistry,
  type Identity,
} from '@ph/platform';
import type { NewEvent, Outbox, Tx } from '@ph/platform/events';
import { and, asc, eq, gt, inArray, max, sql, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Express, Request } from 'express';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { DemoCatalog } from './demo.js';
import {
  centre,
  centreShift,
  configChange,
  district,
  exam,
  proximityPolicy,
  shift,
  type tables,
} from './schema.js';

export type CatalogDb = NodePgDatabase<typeof tables>;

export interface CatalogDeps {
  readonly db: CatalogDb;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly identitySecret: string;
  readonly outbox: Outbox;
  readonly health?: HealthRegistry;
  readonly onCommitted?: () => void;
}

/** Seats per centre-shift (general + ground floor) accepted by the API (openapi.yaml, FR-CENT-002). */
export const MIN_SEATS = 200;
export const MAX_SEATS = 1_200;
const PAGE = 500;

const code = z.string().regex(/^[A-Z0-9][A-Z0-9_-]{0,31}$/, 'must be an upper-case code');
const iso = z.iso.datetime({ offset: true });

const districtsBody = z
  .array(z.object({ code, name: z.string().trim().min(1).max(200) }))
  .min(1)
  .max(1_000);

const policyBody = z.object({
  policy: z.record(code, z.array(code).max(50)),
  /** The version this one was made from: refused if another was published since (optional, as for API clients). */
  baseVersion: z.number().int().min(0).optional(),
});

const shiftsBody = z
  .array(
    z
      .object({
        id: code,
        examId: z.string().min(1),
        startsAt: iso,
        reportingAt: iso,
        gateClosesAt: iso,
        paperId: code,
      })
      .refine((s) => s.reportingAt < s.gateClosesAt && s.gateClosesAt <= s.startsAt, {
        message: 'reportingAt < gateClosesAt <= startsAt',
      }),
  )
  .min(1)
  .max(20);

const centreBody = z.object({
  districtCode: code,
  name: z.string().trim().min(1).max(200),
  address: z.string().trim().min(1).max(500),
  shifts: z
    .array(
      z
        .object({
          shiftId: code,
          generalSeats: z.number().int().min(0),
          groundFloorSeats: z.number().int().min(0),
          scribeSlots: z.number().int().min(0),
        })
        .refine((s) => s.scribeSlots <= s.groundFloorSeats, {
          message: 'scribeSlots must not exceed groundFloorSeats',
        })
        .refine(
          (s) =>
            s.generalSeats + s.groundFloorSeats >= MIN_SEATS &&
            s.generalSeats + s.groundFloorSeats <= MAX_SEATS,
          { message: `generalSeats + groundFloorSeats must be ${MIN_SEATS} to ${MAX_SEATS}` },
        ),
    )
    .min(1)
    .max(20)
    .refine((list) => new Set(list.map((s) => s.shiftId)).size === list.length, {
      message: 'each shift once',
    }),
});

const cancelBody = z.object({
  /** Omit for every shift of the centre. */
  shiftIds: z
    .array(code)
    .min(1)
    .max(20)
    .refine((ids) => new Set(ids).size === ids.length, { message: 'each shift once' })
    .optional(),
  reason: z.string().trim().min(1).max(500),
  /** When the centre became unusable (now or earlier; a future time is refused); now if omitted. */
  effectiveAt: iso.optional(),
});

const unprocessable = (message: string) => new HttpError(422, 'VALIDATION_FAILED', message);

type CentreRow = typeof centre.$inferSelect;
type ShiftRow = typeof shift.$inferSelect;
type CentreShiftRow = typeof centreShift.$inferSelect;

/** CentreShiftConfigured (events.md §6): the full state, so consumers keep the latest version only. */
export function centreShiftConfigured(
  cs: CentreShiftRow,
  c: CentreRow,
  s: ShiftRow,
): NewEvent<Record<string, unknown>> {
  return {
    type: 'CentreShiftConfigured',
    schemaVersion: '1.0',
    aggregate: { type: 'CentreShift', id: cs.id, version: cs.version },
    payload: {
      centreShiftId: cs.id,
      examId: s.examId,
      centreCode: c.code,
      districtCode: c.districtCode,
      shiftId: s.id,
      generalSeats: cs.generalSeats,
      groundFloorSeats: cs.groundFloorSeats,
      scribeSlots: cs.scribeSlots,
      status: cs.status,
      venue: {
        name: c.name,
        address: c.address,
        startsAt: s.startsAt.toISOString(),
        reportingAt: s.reportingAt.toISOString(),
        gateClosesAt: s.gateClosesAt.toISOString(),
      },
      version: cs.version,
    },
  };
}

const proximityPublished = (version: number, policy: Record<string, string[]>): NewEvent => ({
  type: 'ProximityPolicyPublished',
  schemaVersion: '1.0',
  aggregate: { type: 'ProximityPolicy', id: 'proximity', version },
  payload: { version, policy },
});

const centreView = (c: CentreRow, rows: readonly CentreShiftRow[]) => ({
  code: c.code,
  districtCode: c.districtCode,
  name: c.name,
  address: c.address,
  version: c.version,
  shifts: rows
    .filter((r) => r.centreCode === c.code)
    .sort((a, b) => a.shiftId.localeCompare(b.shiftId))
    .map((r) => ({
      shiftId: r.shiftId,
      generalSeats: r.generalSeats,
      groundFloorSeats: r.groundFloorSeats,
      scribeSlots: r.scribeSlots,
      status: r.status,
      version: r.version,
    })),
});

const shiftView = (s: ShiftRow) => ({
  id: s.id,
  examId: s.examId,
  startsAt: s.startsAt.toISOString(),
  reportingAt: s.reportingAt.toISOString(),
  gateClosesAt: s.gateClosesAt.toISOString(),
  paperId: s.paperId,
});

async function audit(
  tx: Tx,
  clock: Clock,
  actor: string,
  entity: string,
  entityId: string,
  version: number,
  body: unknown,
): Promise<void> {
  await tx.insert(configChange).values({ actor, entity, entityId, version, body, at: clock.now() });
}

async function loadPolicies(db: CatalogDb | Tx) {
  const rows = await db
    .select()
    .from(proximityPolicy)
    .orderBy(asc(proximityPolicy.version), asc(proximityPolicy.districtCode));
  const byVersion = new Map<number, Record<string, string[]>>();
  for (const r of rows) {
    const policy = byVersion.get(r.version) ?? {};
    policy[r.districtCode] = r.nearby;
    byVersion.set(r.version, policy);
  }
  return [...byVersion].map(([version, policy]) => ({ version, policy }));
}

/** The exam-setup API (FR-CENT-001..005). Board administrators only. */
export function buildCatalog(deps: CatalogDeps): Express {
  const { db, clock } = deps;
  const admin = requireIdentity(deps.identitySecret, ['BOARD_ADMIN']);
  const actor = (req: Request) => (req.identity as Identity).userId;

  /** Runs a write once per Idempotency-Key, in one transaction with its audit rows and events. */
  async function write<B>(
    req: Request,
    handler: (tx: Tx) => Promise<{ statusCode: number; body: B }>,
  ) {
    const key = requireIdempotencyKey(req.get('idempotency-key'));
    const result = await db.transaction((tx) =>
      idempotent(
        tx,
        {
          scope: `catalog:${actor(req)}`,
          key,
          request: { path: req.path, body: req.body as unknown },
          clock,
        },
        () => handler(tx),
      ),
    );
    deps.onCommitted?.();
    return result;
  }

  return createHttpApp(
    { logger: deps.logger, ...(deps.health ? { health: deps.health } : {}) },
    (app) => {
      app.get('/admin/catalog/districts', admin, async (_req, res) => {
        res.json(await db.select().from(district).orderBy(asc(district.code)));
      });

      app.put('/admin/catalog/districts', admin, ...jsonBody, async (req, res) => {
        const input = districtsBody.parse(req.body);
        const result = await write(req, async (tx) => {
          for (const d of input) {
            await tx
              .insert(district)
              .values(d)
              .onConflictDoUpdate({ target: district.code, set: { name: d.name } });
            await audit(tx, clock, actor(req), 'district', d.code, 1, d);
          }
          return { statusCode: 200, body: { saved: input.length } };
        });
        res.status(result.statusCode).json(result.body);
      });

      app.get('/admin/catalog/proximity-policies', admin, async (_req, res) => {
        res.json(await loadPolicies(db));
      });

      app.post('/admin/catalog/proximity-policies', admin, ...jsonBody, async (req, res) => {
        const { policy, baseVersion } = policyBody.parse(req.body);
        const result = await write(req, async (tx) => {
          const known = new Set((await tx.select().from(district)).map((d) => d.code));
          for (const [from, nearby] of Object.entries(policy)) {
            if (!known.has(from)) throw unprocessable(`unknown district ${from}`);
            for (const to of nearby) {
              if (!known.has(to)) throw unprocessable(`unknown district ${to} near ${from}`);
              if (to === from) throw unprocessable(`${from} lists itself as nearby`);
            }
            if (new Set(nearby).size !== nearby.length) {
              throw unprocessable(`${from} lists a district twice`);
            }
          }
          const missing = [...known].filter((d) => !(d in policy));
          if (missing.length) throw unprocessable(`no entry for ${missing.join(', ')}`);
          // One publisher at a time, so the version read here is still the latest when this one is written.
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('catalog-proximity-policy'))`);
          const [latest] = await tx
            .select({ v: max(proximityPolicy.version) })
            .from(proximityPolicy);
          const current = latest?.v ?? 0;
          if (baseVersion !== undefined && baseVersion !== current) {
            throw new HttpError(
              409,
              'VERSION_CONFLICT',
              `The policy changed: version ${current} is the latest, not ${baseVersion}; reload it`,
            );
          }
          const version = current + 1;
          await tx.insert(proximityPolicy).values(
            Object.entries(policy).map(([districtCode, nearby]) => ({
              version,
              districtCode,
              nearby,
            })),
          );
          await audit(tx, clock, actor(req), 'proximity_policy', 'proximity', version, policy);
          await deps.outbox.add(tx, proximityPublished(version, policy));
          return { statusCode: 201, body: { version, policy } };
        });
        res.status(result.statusCode).json(result.body);
      });

      app.get('/admin/catalog/shifts', admin, async (req, res) => {
        const examId = z.string().min(1).parse(req.query.examId);
        res.json(
          (
            await db.select().from(shift).where(eq(shift.examId, examId)).orderBy(asc(shift.id))
          ).map(shiftView),
        );
      });

      app.put('/admin/catalog/shifts', admin, ...jsonBody, async (req, res) => {
        const input = shiftsBody.parse(req.body);
        const result = await write(req, async (tx) => {
          const exams = new Set((await tx.select({ id: exam.id }).from(exam)).map((e) => e.id));
          for (const s of input) {
            if (!exams.has(s.examId)) throw unprocessable(`unknown exam ${s.examId}`);
            const values = {
              ...s,
              startsAt: new Date(s.startsAt),
              reportingAt: new Date(s.reportingAt),
              gateClosesAt: new Date(s.gateClosesAt),
            };
            const [before] = await tx.select().from(shift).where(eq(shift.id, s.id));
            const [saved] = await tx
              .insert(shift)
              .values(values)
              .onConflictDoUpdate({ target: shift.id, set: values })
              .returning();
            await audit(tx, clock, actor(req), 'shift', s.id, 1, s);
            const timesChanged =
              before &&
              (before.startsAt.getTime() !== saved!.startsAt.getTime() ||
                before.reportingAt.getTime() !== saved!.reportingAt.getTime() ||
                before.gateClosesAt.getTime() !== saved!.gateClosesAt.getTime());
            // Venue times are part of each centre-shift's configuration: publish the new version.
            if (timesChanged) await bumpCentreShifts(tx, eq(centreShift.shiftId, s.id));
          }
          return { statusCode: 200, body: { saved: input.length } };
        });
        res.status(result.statusCode).json(result.body);
      });

      /** Re-publishes the matching centre-shifts with their version incremented. */
      async function bumpCentreShifts(tx: Tx, where: SQL) {
        const rows = await tx.select().from(centreShift).where(where);
        if (rows.length === 0) return;
        const centres = await tx
          .select()
          .from(centre)
          .where(
            inArray(
              centre.code,
              rows.map((r) => r.centreCode),
            ),
          );
        const shifts = await tx.select().from(shift);
        const events = [];
        for (const r of rows) {
          const [bumped] = await tx
            .update(centreShift)
            .set({ version: r.version + 1 })
            .where(eq(centreShift.id, r.id))
            .returning();
          events.push(
            centreShiftConfigured(
              bumped!,
              centres.find((c) => c.code === r.centreCode)!,
              shifts.find((s) => s.id === r.shiftId)!,
            ),
          );
        }
        await deps.outbox.addMany(tx, events);
      }

      app.get('/admin/catalog/centres', admin, async (req, res) => {
        const query = z
          .object({ district: code.optional(), cursor: code.optional() })
          .parse(req.query);
        const filters = [
          ...(query.district ? [eq(centre.districtCode, query.district)] : []),
          ...(query.cursor ? [gt(centre.code, query.cursor)] : []),
        ];
        const centres = await db
          .select()
          .from(centre)
          .where(and(...filters))
          .orderBy(asc(centre.code))
          .limit(PAGE);
        const rows = centres.length
          ? await db
              .select()
              .from(centreShift)
              .where(
                inArray(
                  centreShift.centreCode,
                  centres.map((c) => c.code),
                ),
              )
          : [];
        if (centres.length === PAGE) res.setHeader('x-next-cursor', centres.at(-1)!.code);
        res.json(centres.map((c) => centreView(c, rows)));
      });

      app.put('/admin/catalog/centres/:centreCode', admin, ...jsonBody, async (req, res) => {
        const centreCode = code.parse(req.params.centreCode);
        const input = centreBody.parse(req.body);
        const ifMatch = req.get('if-match')?.replace(/"/g, '').trim();
        const result = await write(req, async (tx) => {
          const [d] = await tx.select().from(district).where(eq(district.code, input.districtCode));
          if (!d) throw unprocessable(`unknown district ${input.districtCode}`);
          const shifts = await tx.select().from(shift);
          for (const s of input.shifts) {
            if (!shifts.some((x) => x.id === s.shiftId)) {
              throw unprocessable(`unknown shift ${s.shiftId}`);
            }
          }
          const [before] = await tx
            .select()
            .from(centre)
            .where(eq(centre.code, centreCode))
            .for('update');
          if (ifMatch !== undefined && String(before?.version ?? 0) !== ifMatch) {
            throw new HttpError(409, 'VERSION_CONFLICT', 'The centre changed; reload it');
          }
          const venueChanged =
            !before ||
            before.name !== input.name ||
            before.address !== input.address ||
            before.districtCode !== input.districtCode;
          let saved = before;
          if (venueChanged) {
            const values = {
              code: centreCode,
              districtCode: input.districtCode,
              name: input.name,
              address: input.address,
            };
            [saved] = before
              ? await tx
                  .update(centre)
                  .set({ ...values, version: before.version + 1 })
                  .where(eq(centre.code, centreCode))
                  .returning()
              : await tx.insert(centre).values(values).returning();
            await audit(tx, clock, actor(req), 'centre', centreCode, saved!.version, values);
          }
          const existing = await tx
            .select()
            .from(centreShift)
            .where(eq(centreShift.centreCode, centreCode));
          const events = [];
          for (const s of input.shifts) {
            const id = `${centreCode}:${s.shiftId}`;
            const old = existing.find((r) => r.id === id);
            const same =
              old &&
              old.generalSeats === s.generalSeats &&
              old.groundFloorSeats === s.groundFloorSeats &&
              old.scribeSlots === s.scribeSlots;
            if (same && !venueChanged) continue;
            const capacity = {
              generalSeats: s.generalSeats,
              groundFloorSeats: s.groundFloorSeats,
              scribeSlots: s.scribeSlots,
            };
            const [row] = old
              ? await tx
                  .update(centreShift)
                  .set({ ...capacity, version: old.version + 1 })
                  .where(eq(centreShift.id, id))
                  .returning()
              : await tx
                  .insert(centreShift)
                  .values({ id, centreCode, shiftId: s.shiftId, ...capacity })
                  .returning();
            await audit(tx, clock, actor(req), 'centre_shift', id, row!.version, capacity);
            events.push(
              centreShiftConfigured(
                row!,
                saved!,
                shifts.find((x) => x.id === s.shiftId)!,
              ),
            );
          }
          // Shifts not in the body keep their capacity; a venue change still re-publishes them.
          if (venueChanged) {
            for (const old of existing.filter(
              (r) => !input.shifts.some((s) => s.shiftId === r.shiftId),
            )) {
              const [row] = await tx
                .update(centreShift)
                .set({ version: old.version + 1 })
                .where(eq(centreShift.id, old.id))
                .returning();
              events.push(
                centreShiftConfigured(
                  row!,
                  saved!,
                  shifts.find((x) => x.id === old.shiftId)!,
                ),
              );
            }
          }
          await deps.outbox.addMany(tx, events);
          const rows = await tx
            .select()
            .from(centreShift)
            .where(eq(centreShift.centreCode, centreCode));
          return { statusCode: 200, body: centreView(saved!, rows) };
        });
        res.setHeader('etag', `"${result.body.version}"`);
        res.status(result.statusCode).json(result.body);
      });

      /**
       * Cancels a centre, or some of its shifts (FR-CENT-003): each named shift becomes CANCELLED for good, is
       * re-published with its new version, and one `CentreCancelled` lists the shifts this call cancelled. Allocation
       * then queues a delta run that moves only their candidates (FR-ALLOC-008). Shifts already cancelled are left as
       * they are, so cancelling again emits nothing. A shift that has started cannot be cancelled.
       */
      app.post('/admin/centres/:centreCode/cancel', admin, ...jsonBody, async (req, res) => {
        const centreCode = code.parse(req.params.centreCode);
        const input = cancelBody.parse(req.body);
        const result = await write(req, async (tx) => {
          const [c] = await tx
            .select()
            .from(centre)
            .where(eq(centre.code, centreCode))
            .for('update');
          if (!c) throw new HttpError(404, 'NOT_FOUND', `No centre ${centreCode}`);
          const rows = await tx
            .select()
            .from(centreShift)
            .where(eq(centreShift.centreCode, centreCode))
            .orderBy(asc(centreShift.shiftId))
            .for('update');
          const named = input.shiftIds ?? rows.map((r) => r.shiftId);
          for (const id of named) {
            if (!rows.some((r) => r.shiftId === id)) {
              throw unprocessable(`centre ${centreCode} has no shift ${id}`);
            }
          }
          const shifts = await tx.select().from(shift);
          const now = clock.now();
          const targets = rows.filter((r) => named.includes(r.shiftId));
          const toCancel = targets.filter((r) => r.status !== 'CANCELLED');
          for (const r of toCancel) {
            const s = shifts.find((x) => x.id === r.shiftId)!;
            if (s.startsAt.getTime() <= now.getTime()) {
              throw new HttpError(
                409,
                'SHIFT_STARTED',
                `Shift ${s.id} has started; it cannot be cancelled`,
              );
            }
          }
          const alreadyCancelled = targets.filter((r) => r.status === 'CANCELLED').map((r) => r.id);
          if (toCancel.length === 0) {
            return {
              statusCode: 202,
              body: { centreCode, cancelled: [] as string[], alreadyCancelled },
            };
          }
          const [bumped] = await tx
            .update(centre)
            .set({ version: c.version + 1 })
            .where(eq(centre.code, centreCode))
            .returning();
          const events: NewEvent<Record<string, unknown>>[] = [];
          for (const r of toCancel) {
            const [row] = await tx
              .update(centreShift)
              .set({ status: 'CANCELLED', version: r.version + 1 })
              .where(eq(centreShift.id, r.id))
              .returning();
            await audit(tx, clock, actor(req), 'centre_shift', r.id, row!.version, {
              status: 'CANCELLED',
              reason: input.reason,
            });
            events.push(
              centreShiftConfigured(
                row!,
                bumped!,
                shifts.find((x) => x.id === r.shiftId)!,
              ),
            );
          }
          // A cancellation takes effect when it is made; effectiveAt records when the centre became unusable.
          if (input.effectiveAt && Date.parse(input.effectiveAt) > now.getTime()) {
            throw unprocessable(
              'effectiveAt must not be in the future: cancel when it takes effect',
            );
          }
          const effectiveAt = input.effectiveAt ?? now.toISOString();
          const cancelled = toCancel.map((r) => r.id);
          // One event per exam (a centre's shifts may belong to different exams).
          const examOf = (r: CentreShiftRow) => shifts.find((x) => x.id === r.shiftId)!.examId;
          for (const examId of [...new Set(toCancel.map(examOf))].sort()) {
            events.push({
              type: 'CentreCancelled',
              schemaVersion: '1.0',
              aggregate: {
                type: 'Centre',
                id: `${centreCode}:${examId}`,
                version: bumped!.version,
              },
              payload: {
                examId,
                centreCode,
                centreShiftIds: toCancel.filter((r) => examOf(r) === examId).map((r) => r.id),
                reason: input.reason,
                effectiveAt,
              },
            });
          }
          await deps.outbox.addMany(tx, events);
          return { statusCode: 202, body: { centreCode, cancelled, alreadyCancelled } };
        });
        res.status(result.statusCode).json(result.body);
      });
    },
  );
}

/**
 * Creates the demo exam's catalog (districts, proximity policy v1, shifts, centres and capacities) and publishes it,
 * if the catalog has no centres yet. Returns whether it seeded.
 */
export async function seedDemoCatalog(
  db: CatalogDb,
  outbox: Outbox,
  catalog: DemoCatalog,
  examName = 'Demo recruitment exam 2026',
): Promise<boolean> {
  return db.transaction(async (tx) => {
    // One seeder at a time when replicas start together.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('catalog-seed'))`);
    if ((await tx.select({ code: centre.code }).from(centre).limit(1)).length > 0) return false;
    await tx.insert(exam).values({ id: catalog.examId, name: examName }).onConflictDoNothing();
    await tx
      .insert(district)
      .values([...catalog.districts])
      .onConflictDoNothing();
    const [latest] = await tx.select({ v: max(proximityPolicy.version) }).from(proximityPolicy);
    if (!latest?.v) {
      const policy = Object.fromEntries(
        Object.entries(catalog.proximity).map(([k, v]) => [k, [...v]]),
      );
      await tx.insert(proximityPolicy).values(
        Object.entries(policy).map(([districtCode, nearby]) => ({
          version: 1,
          districtCode,
          nearby,
        })),
      );
      await outbox.add(tx, proximityPublished(1, policy));
    }
    const shifts = await tx
      .insert(shift)
      .values(
        catalog.shifts.map((s) => ({
          id: s.id,
          examId: catalog.examId,
          startsAt: new Date(s.startsAt),
          reportingAt: new Date(s.reportingAt),
          gateClosesAt: new Date(s.gateClosesAt),
          paperId: s.paperId,
        })),
      )
      .onConflictDoNothing()
      .returning();
    const allShifts = shifts.length ? shifts : await tx.select().from(shift);
    const centres = await tx
      .insert(centre)
      .values(
        catalog.centres.map((c) => ({
          code: c.code,
          districtCode: c.districtCode,
          name: c.name,
          address: c.address,
        })),
      )
      .returning();
    const rows = await tx
      .insert(centreShift)
      .values(
        catalog.centres.flatMap((c) =>
          c.shifts.map((s) => ({
            id: `${c.code}:${s.shiftId}`,
            centreCode: c.code,
            shiftId: s.shiftId,
            generalSeats: s.generalSeats,
            groundFloorSeats: s.groundFloorSeats,
            scribeSlots: s.scribeSlots,
          })),
        ),
      )
      .returning();
    await outbox.addMany(
      tx,
      rows.map((r) =>
        centreShiftConfigured(
          r,
          centres.find((c) => c.code === r.centreCode)!,
          allShifts.find((s) => s.id === r.shiftId)!,
        ),
      ),
    );
    return true;
  });
}
