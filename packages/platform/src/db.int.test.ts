import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Writable } from 'node:stream';
import { pgTable, text } from 'drizzle-orm/pg-core';
import { createDatabase, runMigrations } from './db.js';
import { createLogger } from './logger.js';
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

  it('keeps working after Postgres drops its connections, and logs a warning', async () => {
    const lines: string[] = [];
    const destination = new Writable({
      write(chunk: Buffer, _enc, done) {
        lines.push(chunk.toString());
        done();
      },
    });
    const logger = createLogger({ service: 'test', destination });
    const database = createDatabase({ url: testDb.url, applicationName: 'ph-survivor', logger });
    const admin = new pg.Client({ connectionString: testDb.url });
    await admin.connect();
    try {
      await database.pool.query('SELECT 1'); // leaves an idle connection in the pool
      await admin.query(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'ph-survivor'",
      );
      await vi.waitFor(() => expect(lines.join('')).toContain('idle database connection lost'));
      const { rows } = await database.pool.query<{ ok: number }>('SELECT 1 AS ok');
      expect(rows).toEqual([{ ok: 1 }]);
    } finally {
      await admin.end();
      await database.close();
    }
  });

  it('logs a unique violation without the phone number that caused it', async () => {
    const candidate = pgTable('candidate', {
      id: text('id').primaryKey(),
      phone: text('phone').unique(),
    });
    const lines: string[] = [];
    const destination = new Writable({
      write(chunk: Buffer, _enc, done) {
        lines.push(chunk.toString());
        done();
      },
    });
    const logger = createLogger({ service: 'test', destination });
    const database = createDatabase({ url: testDb.url, schema: 'pii' });
    try {
      await database.pool.query('CREATE SCHEMA pii');
      await database.pool.query(
        'CREATE TABLE pii.candidate (id text PRIMARY KEY, phone text UNIQUE)',
      );
      await database.db.insert(candidate).values({ id: 'c-1', phone: '9876543213' });
      const err: unknown = await database.db
        .insert(candidate)
        .values({ id: 'c-2', phone: '9876543213' })
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      expect(String((err as Error).message)).toContain('9876543213'); // Drizzle puts it there...
      logger.error({ err }, 'insert failed');
      const line = lines.join('');
      expect(line).toContain('candidate_phone_key'); // ...the constraint name is kept for debugging
      expect(line).not.toContain('9876543213'); // ...but the logged line never carries the value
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
