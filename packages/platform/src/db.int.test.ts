import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, runMigrations } from './db.js';
import { postgresCheck, HealthRegistry } from './health.js';
import { createTestDatabase, type TestDatabase } from './testing.js';

/** A one-migration folder in drizzle-kit's layout. */
function writeMigrations(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ph-migrations-'));
  mkdirSync(join(dir, 'meta'));
  writeFileSync(
    join(dir, 'meta', '_journal.json'),
    JSON.stringify({
      version: '7',
      dialect: 'postgresql',
      entries: [{ idx: 0, version: '7', when: 1764900000000, tag: '0000_init', breakpoints: true }],
    }),
  );
  writeFileSync(
    join(dir, '0000_init.sql'),
    [
      'CREATE TABLE centre (id text PRIMARY KEY, capacity integer NOT NULL CHECK (capacity >= 0));',
      "INSERT INTO centre VALUES ('c-1', 120);",
    ].join('\n--> statement-breakpoint\n'),
  );
  return dir;
}

describe('database helper (needs the Postgres container)', () => {
  let testDb: TestDatabase;
  let migrations: string;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    migrations = writeMigrations();
  });

  afterAll(async () => {
    await testDb?.drop();
    rmSync(migrations, { recursive: true, force: true });
  });

  it('gives each caller its own empty database', async () => {
    const other = await createTestDatabase();
    try {
      expect(other.name).not.toBe(testDb.name);
      const client = new pg.Client({ connectionString: other.url });
      await client.connect();
      const { rows } = await client.query<{ n: string }>(
        "SELECT count(*) AS n FROM information_schema.tables WHERE table_schema = 'public'",
      );
      await client.end();
      expect(rows[0]?.n).toBe('0');
    } finally {
      await other.drop();
    }
  });

  it('migrates into the configured schema, once, even when replicas start together', async () => {
    const replicas = [1, 2, 3].map(() =>
      createDatabase({ url: testDb.url, schema: 'allocation', applicationName: 'test' }),
    );
    try {
      await Promise.all(replicas.map((r) => runMigrations(r, migrations)));
      const [first] = replicas;
      const { rows } = await first!.pool.query<{ id: string; capacity: number }>(
        'SELECT id, capacity FROM centre',
      );
      expect(rows).toEqual([{ id: 'c-1', capacity: 120 }]);
      const applied = await first!.pool.query<{ n: string }>(
        'SELECT count(*) AS n FROM allocation.__drizzle_migrations',
      );
      expect(applied.rows[0]?.n).toBe('1');
      const where = await first!.pool.query<{ table_schema: string }>(
        "SELECT table_schema FROM information_schema.tables WHERE table_name = 'centre'",
      );
      expect(where.rows).toEqual([{ table_schema: 'allocation' }]);
    } finally {
      await Promise.all(replicas.map((r) => r.close()));
    }
  });

  it('enforces CHECK constraints from the migration', async () => {
    const database = createDatabase({ url: testDb.url, schema: 'allocation' });
    try {
      await expect(database.pool.query("INSERT INTO centre VALUES ('c-2', -1)")).rejects.toThrow(
        /check constraint/,
      );
    } finally {
      await database.close();
    }
  });

  it('reports the database as ready through a health check', async () => {
    const database = createDatabase({ url: testDb.url });
    try {
      const report = await new HealthRegistry()
        .register('db', postgresCheck(database.pool))
        .readiness();
      expect(report.status).toBe('ok');
    } finally {
      await database.close();
    }
  });

  it("stops a service login from opening another service's database (ADR-002)", async () => {
    const intruder = new pg.Client({
      connectionString: 'postgres://ph_payment:ph_payment_local_only@localhost:5432/ph_application',
    });
    await expect(intruder.connect()).rejects.toThrow(/permission denied/);
    await intruder.end().catch(() => undefined);
  });
});
