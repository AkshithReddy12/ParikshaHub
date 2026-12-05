import { randomBytes } from 'node:crypto';
import pg from 'pg';

/** Superuser URL of the local Postgres container (docker-compose.yml); override with TEST_DATABASE_ADMIN_URL. */
export const DEFAULT_ADMIN_URL = 'postgres://ph_root:ph_root_local_only@localhost:5432/postgres';

export interface TestDatabase {
  /** Connection URL of the fresh database. */
  readonly url: string;
  readonly name: string;
  /** Drops the database, closing any connections still open to it. */
  drop(): Promise<void>;
}

/**
 * Creates an empty, uniquely named database so each test file starts clean and tests never share state.
 * Needs the Postgres container (`docker compose up -d postgres`).
 */
export async function createTestDatabase(
  adminUrl: string = process.env.TEST_DATABASE_ADMIN_URL ?? DEFAULT_ADMIN_URL,
): Promise<TestDatabase> {
  const name = `ph_test_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return {
    url: url.toString(),
    name,
    async drop() {
      const client = new pg.Client({ connectionString: adminUrl });
      await client.connect();
      try {
        await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      } finally {
        await client.end();
      }
    },
  };
}
