import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Logger } from 'pino';

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

export interface DatabaseOptions<TSchema extends Record<string, unknown>> {
  /** The service's own connection URL (its own login role). */
  readonly url: string;
  /** Postgres schema the service's tables live in; set as `search_path`. Default `public`. */
  readonly schema?: string;
  /** Drizzle table definitions, for typed relational queries. */
  readonly tables?: TSchema;
  /** Shown in `pg_stat_activity`, e.g. "payment". */
  readonly applicationName?: string;
  readonly maxConnections?: number;
  /** How long to wait for a new connection before failing the query. Default 5 s. */
  readonly connectionTimeoutMs?: number;
  /** Receives idle-connection errors (for example a Postgres restart) at warn level. */
  readonly logger?: Logger;
}

export interface Database<TSchema extends Record<string, unknown>> {
  readonly db: NodePgDatabase<TSchema>;
  readonly pool: pg.Pool;
  readonly schema: string;
  close(): Promise<void>;
}

/** One connection pool and Drizzle instance for one service's database (ADR-002, ADR-003). */
export function createDatabase<TSchema extends Record<string, unknown> = Record<string, never>>(
  options: DatabaseOptions<TSchema>,
): Database<TSchema> {
  const schema = options.schema ?? 'public';
  if (!IDENTIFIER.test(schema)) throw new Error(`Invalid database schema name: ${schema}`);
  const pool = new pg.Pool({
    connectionString: options.url,
    max: options.maxConnections ?? 10,
    application_name: options.applicationName,
    connectionTimeoutMillis: options.connectionTimeoutMs ?? 5000,
    options: `-c search_path=${schema}`,
  });
  // An idle connection dropped by the server (restart, failover, pg_terminate_backend) emits 'error' on the pool.
  // Without a listener Node treats it as unhandled and the process exits; the pool already discards the connection.
  pool.on('error', (err) => {
    options.logger?.warn({ err }, 'idle database connection lost; the pool will reconnect');
  });
  const db = drizzle({ client: pool, schema: options.tables ?? ({} as TSchema) });
  return { db, pool, schema, close: () => pool.end() };
}

/**
 * Applies the service's SQL migrations from `migrationsFolder`. The bookkeeping table lives in the service's own
 * schema, so the same files work for one database per service or one schema per service. A Postgres advisory lock
 * makes replicas that start together take turns instead of racing.
 */
export async function runMigrations<TSchema extends Record<string, unknown>>(
  database: Database<TSchema>,
  migrationsFolder: string,
  /** Bookkeeping table; the platform's own tables use a separate one so they never clash with the service's. */
  migrationsTable = '__drizzle_migrations',
): Promise<void> {
  const lockClient = await database.pool.connect();
  const lockKey = `ph:migrate:${database.schema}:${migrationsTable}`;
  try {
    await lockClient.query('SELECT pg_advisory_lock(hashtext($1))', [lockKey]);
    await database.pool.query(`CREATE SCHEMA IF NOT EXISTS ${database.schema}`);
    await migrate(database.db, {
      migrationsFolder,
      migrationsSchema: database.schema,
      migrationsTable,
    });
  } finally {
    await lockClient
      .query('SELECT pg_advisory_unlock(hashtext($1))', [lockKey])
      .catch(() => undefined);
    lockClient.release();
  }
}

/** Creates the platform's shared tables (outbox, inbox, projection_cursor) in the service's schema. Run it first. */
export function runPlatformMigrations<TSchema extends Record<string, unknown>>(
  database: Database<TSchema>,
): Promise<void> {
  const folder = fileURLToPath(new URL('../drizzle', import.meta.url));
  return runMigrations(database, folder, '__ph_platform_migrations');
}
