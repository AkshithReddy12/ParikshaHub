import { createServer, type Server } from 'node:http';
import type { Logger } from 'pino';

/** Resolves if the dependency is reachable; rejects (or hangs past the timeout) if not. */
export type HealthCheck = () => Promise<unknown>;

export interface CheckResult {
  readonly ok: boolean;
  readonly ms: number;
  /** "timeout" or "error"; details go to the log, not the response. */
  readonly error?: 'timeout' | 'error';
}

export interface ReadinessReport {
  readonly status: 'ok' | 'fail';
  readonly checks: Readonly<Record<string, CheckResult>>;
}

const TIMEOUT = Symbol('timeout');

/** Named readiness checks for one component: its database, broker channel, Redis (ADR-010). */
export class HealthRegistry {
  readonly #checks = new Map<string, HealthCheck>();

  constructor(
    private readonly logger?: Logger,
    /** Each check must answer within this time (operations.md: 1 s). */
    private readonly timeoutMs = 1000,
  ) {}

  register(name: string, check: HealthCheck): this {
    this.#checks.set(name, check);
    return this;
  }

  /** Runs every check in parallel, each bounded by the timeout. */
  async readiness(): Promise<ReadinessReport> {
    const entries = await Promise.all(
      [...this.#checks].map(async ([name, check]) => [name, await this.#run(name, check)] as const),
    );
    const checks = Object.fromEntries(entries);
    return { status: entries.every(([, r]) => r.ok) ? 'ok' : 'fail', checks };
  }

  async #run(name: string, check: HealthCheck): Promise<CheckResult> {
    const started = performance.now();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<typeof TIMEOUT>((resolve) => {
      timer = setTimeout(() => resolve(TIMEOUT), this.timeoutMs);
    });
    try {
      const outcome = await Promise.race([check(), timeout]);
      const ms = Math.round(performance.now() - started);
      if (outcome === TIMEOUT) {
        this.logger?.warn({ check: name, ms }, 'readiness check timed out');
        return { ok: false, ms, error: 'timeout' };
      }
      return { ok: true, ms };
    } catch (err) {
      const ms = Math.round(performance.now() - started);
      this.logger?.warn({ check: name, ms, err }, 'readiness check failed');
      return { ok: false, ms, error: 'error' };
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Something with a `query` method, such as a `pg` Pool. */
export const postgresCheck =
  (pool: { query(sql: string): Promise<unknown> }): HealthCheck =>
  () =>
    pool.query('SELECT 1');

/** Something with a `ping` method, such as an ioredis client. */
export const redisCheck =
  (redis: { ping(): Promise<unknown> }): HealthCheck =>
  () =>
    redis.ping();

export interface HealthServerOptions {
  readonly registry: HealthRegistry;
  readonly port: number;
  readonly host?: string;
}

/**
 * A minimal HTTP server for `GET /healthz` (process is up: always 200) and `GET /readyz` (200 when every check passes,
 * otherwise 503). Workers without an API use it as is; HTTP services mount the same handlers in their own router.
 */
export async function startHealthServer(options: HealthServerOptions): Promise<Server> {
  const server = createServer((req, res) => {
    const send = (status: number, body: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    const path = (req.url ?? '/').split('?')[0];
    if (req.method !== 'GET') return send(405, { error: 'method not allowed' });
    if (path === '/healthz') return send(200, { status: 'ok' });
    if (path === '/readyz') {
      options.registry.readiness().then(
        (report) => send(report.status === 'ok' ? 200 : 503, report),
        () => send(503, { status: 'fail' }),
      );
      return;
    }
    send(404, { error: 'not found' });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host ?? '0.0.0.0', () => resolve());
  });
  return server;
}
