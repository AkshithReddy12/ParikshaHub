import { fileURLToPath } from 'node:url';
import { demoCatalog } from '@ph/catalog';
import {
  ManualClock,
  createDatabase,
  createLogger,
  runMigrations,
  runPlatformMigrations,
} from '@ph/platform';
import { Outbox } from '@ph/platform/events';
import { createTestDatabase } from '@ph/platform/testing';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { requestRun } from './app.js';
import { generateCandidates, insertCandidates, insertCapacity, readDemand } from './load.js';
import { runAllocation } from './runs.js';
import { allocationRun, tables } from './schema.js';
import { MemorySnapshotStore } from './storage.js';

/**
 * The brief's scale: 450 centres × 3 shifts (about 9.45 lakh seats) and 9 lakh candidates, timed end to end. Takes a few
 * minutes, so it runs on request: ALLOC_LOAD=900000 pnpm exec vitest run --project integration scale
 */
const COUNT = Number(process.env.ALLOC_LOAD ?? 0);

describe.skipIf(!COUNT)(`base run at scale (${COUNT} candidates)`, () => {
  it(
    'allocates within the 10-minute budget and stays within capacity',
    async () => {
      const testDb = await createTestDatabase();
      const database = createDatabase({ url: testDb.url, tables, maxConnections: 6 });
      const clock = new ManualClock('2027-01-20T10:00:00Z');
      const outbox = new Outbox({ producer: 'allocation', clock });
      try {
        await runPlatformMigrations(database);
        await runMigrations(database, fileURLToPath(new URL('../drizzle', import.meta.url)));
        const examId = 'EXAM-2026';
        let t = performance.now();
        await insertCapacity(database.pool, demoCatalog({ examId }));
        const demand = await readDemand(database.pool, examId);
        await insertCandidates(
          database.pool,
          examId,
          generateCandidates({ examId, candidates: COUNT, seed: 42, ...demand }),
        );
        const seedMs = performance.now() - t;
        const run = await database.db.transaction((tx) =>
          requestRun(tx, { outbox, clock }, { examId, verifyOnly: false, requestedBy: 'load' }),
        );
        t = performance.now();
        await runAllocation(
          {
            database,
            clock,
            outbox,
            store: new MemorySnapshotStore(),
            logger: createLogger({ service: 'scale', level: 'info' }),
          },
          run.id,
        );
        const runMs = performance.now() - t;
        const [done] = await database.db
          .select()
          .from(allocationRun)
          .where(eq(allocationRun.id, run.id));
        const { rows } = await database.pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM seat_counter
          WHERE used_general > cap_general + released_gf_to_general
             OR used_ground_floor + released_gf_to_general > cap_ground_floor OR used_scribe > cap_scribe`,
        );
        process.stdout.write(
          `${JSON.stringify({
            candidates: COUNT,
            seats: demand.districts.reduce((s, d) => s + d.seats, 0),
            seedSeconds: Math.round(seedMs / 100) / 10,
            runSeconds: Math.round(runMs / 100) / 10,
            summary: done!.summary,
          })}\n`,
        );
        expect(done!.status).toBe('COMPUTED');
        expect(done!.written).toBe(COUNT);
        expect(rows[0]!.n).toBe(0);
        expect(runMs).toBeLessThan(10 * 60_000);
      } finally {
        await database.close();
        await testDb.drop();
      }
    },
    30 * 60_000,
  );
});
