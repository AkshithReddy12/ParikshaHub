import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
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

export interface InjectOptions {
  readonly method?: string;
  readonly url: string;
  readonly headers?: Record<string, string>;
  /** Sent as JSON. */
  readonly payload?: unknown;
  /** Sent as is, for malformed bodies. */
  readonly rawBody?: string;
}

export interface InjectedResponse {
  readonly statusCode: number;
  readonly headers: Record<string, string>;
  readonly body: string;
  json<T = unknown>(): T;
}

const servers = new WeakMap<object, Promise<{ server: Server; base: string }>>();

/**
 * Sends one request to an Express app over a real loopback socket (started on first use, on a free port) and reads
 * the whole response. Close the servers with `closeInjected(app)` in `afterAll` when the test file keeps running.
 */
export async function inject(
  app: (req: IncomingMessage, res: ServerResponse) => void,
  options: InjectOptions,
): Promise<InjectedResponse> {
  let started = servers.get(app);
  if (!started) {
    started = new Promise((resolve, reject) => {
      const server = createServer(app);
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () =>
        resolve({ server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }),
      );
    });
    servers.set(app, started);
  }
  const { base } = await started;
  const body =
    options.rawBody ??
    (options.payload === undefined ? undefined : JSON.stringify(options.payload));
  const res = await fetch(`${base}${options.url}`, {
    method: options.method ?? 'GET',
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...options.headers,
    },
    ...(body === undefined ? {} : { body }),
  });
  const text = await res.text();
  return {
    statusCode: res.status,
    headers: Object.fromEntries(res.headers.entries()),
    body: text,
    json: <T>() => JSON.parse(text) as T,
  };
}

/** Closes the server `inject` started for `app`, if any. */
export async function closeInjected(app: object): Promise<void> {
  const started = servers.get(app);
  if (!started) return;
  servers.delete(app);
  const { server } = await started;
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
