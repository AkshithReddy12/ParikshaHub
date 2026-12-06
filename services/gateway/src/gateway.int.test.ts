import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import {
  ManualClock,
  createDatabase,
  createLogger,
  loadConfig,
  runMigrations,
  verifyIdentity,
  type Database,
} from '@ph/platform';
import { closeInjected, createTestDatabase, inject, type TestDatabase } from '@ph/platform/testing';
import { eq } from 'drizzle-orm';
import express, { type Express } from 'express';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildGateway, type ClockControl } from './app.js';
import { gatewayEnvSchema } from './config.js';
import { appUser, session, tables } from './schema.js';
import { demoUsername, seedDemoUsers } from './seed.js';
import { Sessions } from './sessions.js';

const PASSWORD = 'demo-password-1';
const SECRET = 'internal-secret-for-tests';
const DEPLOYED_SECRETS = {
  INTERNAL_IDENTITY_SECRET: SECRET,
  DEMO_PASSWORD: 'not-the-local-default',
};
const TRACE = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

describe('gateway (needs the Postgres container)', () => {
  let testDb: TestDatabase;
  let database: Database<typeof tables>;
  let upstream: Server;
  const apps: Express[] = [];
  let upstreamUrl: string;
  const seen: Record<string, unknown>[] = [];
  const clockChanges: unknown[] = [];
  const sessionClock = new ManualClock('2026-12-05T10:00:00Z');
  const clock: ClockControl = {
    describe: () => ({ mode: 'real' }),
    change: (c) => Promise.resolve(void clockChanges.push(c)),
  };
  const faults: unknown[] = [];

  const gateway = (
    env: Record<string, string> = {},
    logger = createLogger({ service: 'gateway-test', level: 'silent' }),
  ) => {
    const config = loadConfig(gatewayEnvSchema, {
      REDIS_URL: 'redis://localhost:6379',
      INTERNAL_IDENTITY_SECRET: SECRET,
      TEST_CONTROL_ENABLED: 'true',
      ECHO_URL: upstreamUrl,
      APPLICATION_URL: upstreamUrl,
      PAYMENT_URL: upstreamUrl,
      CATALOG_URL: upstreamUrl,
      ALLOCATION_URL: upstreamUrl,
      ADMITCARD_URL: upstreamUrl,
      SCANNING_URL: upstreamUrl,
      EVALUATION_URL: upstreamUrl,
      PUBLIC_READ_URL: upstreamUrl,
      SIMULATOR_URL_PAYMENT: 'http://payment-sim.test',
      ...env,
    });
    const app = buildGateway({
      config,
      logger,
      sessions: new Sessions(database.db, sessionClock, 30 * 60_000),
      clock,
      fetch: ((url: string, init: RequestInit) => {
        faults.push({
          url,
          method: init.method,
          ...(init.body ? { body: JSON.parse(init.body as string) as unknown } : {}),
        });
        return Promise.resolve(Response.json({ applied: true }));
      }) as typeof fetch,
    });
    apps.push(app);
    return app;
  };

  const login = async (app: Express, role: string, password = PASSWORD) =>
    inject(app, {
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: demoUsername(role as never), password },
    });
  const tokenFor = async (app: Express, role: string) =>
    (await login(app, role)).json<{ token: string }>().token;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    database = createDatabase({ url: testDb.url, tables });
    await runMigrations(database, fileURLToPath(new URL('../drizzle', import.meta.url)));
    await seedDemoUsers(database.db, PASSWORD);
    await seedDemoUsers(database.db, PASSWORD); // idempotent

    const echo = express();
    echo.use(express.json());
    echo.all('/{*path}', (req, res) => {
      seen.push({ url: req.url, headers: req.headers, body: req.body as unknown });
      res.json({ ok: true, identity: verifyIdentity(req.headers, SECRET) ?? null });
    });
    upstream = await new Promise<Server>((resolve) => {
      const s = echo.listen(0, '127.0.0.1', () => resolve(s));
    });
    upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    for (const app of apps) await closeInjected(app);
    upstream?.closeAllConnections();
    await new Promise((resolve) => upstream?.close(resolve));
    await database?.close();
    await testDb?.drop();
  });

  it('seeds one login per role and logs each in', async () => {
    const app = gateway();
    for (const role of ['CANDIDATE', 'BOARD_ADMIN', 'INVIGILATOR', 'DEPARTMENT', 'HUB']) {
      const res = await login(app, role);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ role, token: expect.any(String) as unknown });
    }
  });

  it('refuses a wrong password and an unknown user the same way, and stores only token hashes', async () => {
    const app = gateway();
    const wrong = await login(app, 'BOARD_ADMIN', 'not-the-password');
    const unknown = await inject(app, {
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'nobody', password: PASSWORD },
    });
    expect(wrong.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(wrong.json<{ error: { code: string } }>().error.code).toBe('INVALID_CREDENTIALS');
    expect(unknown.json<{ error: { code: string } }>().error.code).toBe('INVALID_CREDENTIALS');

    const token = await tokenFor(app, 'FINANCE');
    const rows = await database.db.select().from(session);
    expect(rows.every((r) => !r.tokenHash.toString('utf8').includes(token))).toBe(true);
  });

  it('rate-limits login attempts per address with 429 and Retry-After', async () => {
    const app = gateway({ LOGIN_RATE_LIMIT_PER_MINUTE: '3' });
    const codes = [];
    for (let i = 0; i < 4; i += 1)
      codes.push((await login(app, 'HELPDESK', 'wrong-password')).statusCode);
    expect(codes).toEqual([401, 401, 401, 429]);
    const limited = await login(app, 'HELPDESK');
    expect(limited.headers['retry-after']).toBeDefined();
    expect(limited.json<{ error: { code: string } }>().error.code).toBe('RATE_LIMITED');
  });

  it('behind the proxy, still limits a client that sends a different X-Forwarded-For each time', async () => {
    const app = gateway({
      TRUST_PROXY: 'true',
      LOGIN_RATE_LIMIT_PER_MINUTE: '3',
      ...DEPLOYED_SECRETS,
    });
    const codes = [];
    for (let i = 1; i <= 6; i += 1) {
      // The client forges an entry; Caddy appends the address it really saw, which is the one that counts.
      const res = await inject(app, {
        method: 'POST',
        url: '/api/v1/auth/login',
        headers: { 'x-forwarded-for': `198.51.100.${i}, 203.0.113.7` },
        payload: { username: demoUsername('HUB'), password: 'wrong-password' },
      });
      codes.push(res.statusCode);
    }
    expect(codes).toEqual([401, 401, 401, 429, 429, 429]);
  });

  it('rotates demo passwords when the gateway restarts with a new DEMO_PASSWORD', async () => {
    const app = gateway();
    await seedDemoUsers(database.db, 'rotated-password-2');
    try {
      expect((await login(app, 'SUBJECT_EXPERT', PASSWORD)).statusCode).toBe(401);
      expect((await login(app, 'SUBJECT_EXPERT', 'rotated-password-2')).statusCode).toBe(200);
    } finally {
      await seedDemoUsers(database.db, PASSWORD);
    }
    expect((await login(app, 'SUBJECT_EXPERT', PASSWORD)).statusCode).toBe(200);
  });

  it('marks login and logout responses no-store', async () => {
    const app = gateway();
    const res = await login(app, 'CANDIDATE');
    expect(res.headers['cache-control']).toBe('no-store');
    const failed = await login(app, 'CANDIDATE', 'wrong-password');
    expect(failed.headers['cache-control']).toBe('no-store');
  });

  it('shares rate-limit counters across gateway replicas through Redis', async () => {
    const redis = new Redis('redis://localhost:6379');
    try {
      const prefix = `test:ratelimit:${randomUUID()}:`;
      const replica = () =>
        buildGateway({
          config: loadConfig(gatewayEnvSchema, {
            REDIS_URL: 'redis://localhost:6379',
            INTERNAL_IDENTITY_SECRET: SECRET,
            LOGIN_RATE_LIMIT_PER_MINUTE: '3',
          }),
          logger: createLogger({ service: 'gateway-test', level: 'silent' }),
          sessions: new Sessions(database.db, sessionClock, 30 * 60_000),
          redis,
          rateLimitPrefix: prefix,
        });
      const [a, b] = [replica(), replica()];
      apps.push(a, b);
      const codes = [];
      for (const app of [a, b, a, b])
        codes.push((await login(app, 'HUB', 'wrong-password')).statusCode);
      expect(codes).toEqual([401, 401, 401, 429]);
      expect(await redis.keys(`${prefix}*`)).not.toEqual([]);
    } finally {
      redis.disconnect();
    }
  });

  it('expires sessions, ends them on logout, and refuses disabled users', async () => {
    const app = gateway();
    const token = await tokenFor(app, 'CONTROLLER');
    const auth = { authorization: `Bearer ${token}` };
    expect((await inject(app, { url: '/api/v1/echo/x', headers: auth })).statusCode).toBe(200);
    sessionClock.advance(31 * 60_000);
    expect((await inject(app, { url: '/api/v1/echo/x', headers: auth })).statusCode).toBe(401);

    const fresh = { authorization: `Bearer ${await tokenFor(app, 'CONTROLLER')}` };
    expect(
      (await inject(app, { method: 'POST', url: '/api/v1/auth/logout', headers: fresh }))
        .statusCode,
    ).toBe(204);
    expect((await inject(app, { url: '/api/v1/echo/x', headers: fresh })).statusCode).toBe(401);

    const evaluator = await tokenFor(app, 'EVALUATOR');
    await database.db
      .update(appUser)
      .set({ disabled: true })
      .where(eq(appUser.username, demoUsername('EVALUATOR')));
    expect((await login(app, 'EVALUATOR')).statusCode).toBe(401);
    expect(
      (
        await inject(app, {
          url: '/api/v1/echo/x',
          headers: { authorization: `Bearer ${evaluator}` },
        })
      ).statusCode,
    ).toBe(401);
  });

  it('lets only BOARD_ADMIN use the test-control API', async () => {
    const app = gateway();
    const admin = { authorization: `Bearer ${await tokenFor(app, 'BOARD_ADMIN')}` };
    const candidate = { authorization: `Bearer ${await tokenFor(app, 'CANDIDATE')}` };
    expect((await inject(app, { url: '/api/v1/test/clock' })).statusCode).toBe(401);
    expect((await inject(app, { url: '/api/v1/test/clock', headers: candidate })).statusCode).toBe(
      403,
    );
    expect((await inject(app, { url: '/api/v1/test/clock', headers: admin })).statusCode).toBe(200);

    const put = await inject(app, {
      method: 'PUT',
      url: '/api/v1/test/clock',
      headers: admin,
      payload: { mode: 'frozen', at: '2027-01-01T00:00:00Z' },
    });
    expect(put.statusCode).toBe(200);
    expect(clockChanges).toEqual([{ mode: 'frozen', at: '2027-01-01T00:00:00Z' }]);
    const bad = await inject(app, {
      method: 'PUT',
      url: '/api/v1/test/clock',
      headers: admin,
      payload: { mode: 'x' },
    });
    expect(bad.statusCode).toBe(422);

    const fault = await inject(app, {
      method: 'PUT',
      url: '/api/v1/test/faults/payment',
      headers: admin,
      payload: { timeoutRate: 0.5 },
    });
    expect(fault.statusCode).toBe(200);
    const release = await inject(app, {
      method: 'POST',
      url: '/api/v1/test/simulators/payment/release',
      headers: admin,
      payload: { count: 1 },
    });
    expect(release.statusCode).toBe(200);
    const state = await inject(app, {
      url: '/api/v1/test/simulators/payment/state',
      headers: admin,
    });
    expect(state.statusCode).toBe(200);
    expect(
      (
        await inject(app, {
          method: 'POST',
          url: '/api/v1/test/simulators/payment/drop-tables',
          headers: admin,
          payload: {},
        })
      ).statusCode,
    ).toBe(422);
    expect(
      (
        await inject(app, {
          method: 'POST',
          url: '/api/v1/test/simulators/payment/reset',
          headers: candidate,
          payload: {},
        })
      ).statusCode,
    ).toBe(403);
    expect(faults).toEqual([
      {
        url: 'http://payment-sim.test/control/faults',
        method: 'PUT',
        body: { timeoutRate: 0.5 },
      },
      { url: 'http://payment-sim.test/control/release', method: 'POST', body: { count: 1 } },
      { url: 'http://payment-sim.test/control/state', method: 'GET' },
    ]);
    const notRunning = await inject(app, {
      method: 'PUT',
      url: '/api/v1/test/faults/sms',
      headers: admin,
      payload: {},
    });
    expect(notRunning.statusCode).toBe(503);
  });

  it('registers a candidate once, with a fresh candidate id, and refuses reserved or taken usernames', async () => {
    const app = gateway();
    const register = (username: string, password = 'a-long-password') =>
      inject(app, {
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { username, password },
      });
    const name = `asha.${randomUUID().slice(0, 8)}`;
    const first = await register(name);
    expect(first.statusCode).toBe(201);
    const session = first.json<{ token: string; role: string }>();
    expect(session.role).toBe('CANDIDATE');
    const whoAmI = async (token: string) =>
      (
        await inject(app, { url: '/api/v1/echo', headers: { authorization: `Bearer ${token}` } })
      ).json<{ identity: { candidateId: string } }>().identity.candidateId;
    const candidateId = await whoAmI(session.token);
    expect(candidateId).toMatch(/^[0-9a-f-]{36}$/);
    expect((await register(name)).statusCode).toBe(409);
    expect((await register(name)).json()).toMatchObject({ error: { code: 'USERNAME_TAKEN' } });
    expect((await register('demo.candidate')).statusCode).toBe(422);
    expect((await register(`x${randomUUID().slice(0, 6)}`, 'short')).statusCode).toBe(422);
    const login = await inject(app, {
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: name, password: 'a-long-password' },
    });
    expect(await whoAmI(login.json<{ token: string }>().token)).toBe(candidateId);
    // Each registration is a different candidate.
    const other = await register(`ravi.${randomUUID().slice(0, 8)}`);
    expect(await whoAmI(other.json<{ token: string }>().token)).not.toBe(candidateId);
  });

  it('routes candidate application and payment calls, and lets the gateway callback in without a login', async () => {
    const app = gateway();
    const candidate = { authorization: `Bearer ${await tokenFor(app, 'CANDIDATE')}` };
    const admin = { authorization: `Bearer ${await tokenFor(app, 'BOARD_ADMIN')}` };
    seen.length = 0;
    for (const url of [
      '/me/application',
      '/me/uploads',
      '/me/documents',
      '/me/fees',
      '/me/orders/x',
    ]) {
      expect((await inject(app, { url: `/api/v1${url}`, headers: candidate })).statusCode).toBe(
        200,
      );
      expect((await inject(app, { url: `/api/v1${url}`, headers: admin })).statusCode).toBe(403);
    }
    const callback = await inject(app, {
      method: 'POST',
      url: '/api/v1/callbacks/payment',
      payload: { gatewayEventId: 'gev_1' },
    });
    expect(callback.statusCode).toBe(200);
    expect(callback.json()).toMatchObject({ identity: null });
    expect(seen.map((s) => (s as { url: string }).url)).toEqual([
      '/me/application',
      '/me/uploads',
      '/me/documents',
      '/me/fees',
      '/me/orders/x',
      '/callbacks/payment',
    ]);
  });

  it('routes exam setup to board administrators and allocation to the controller and board administrators', async () => {
    const app = gateway();
    const as = async (role: 'BOARD_ADMIN' | 'CONTROLLER' | 'CANDIDATE') => ({
      authorization: `Bearer ${await tokenFor(app, role)}`,
    });
    const [admin, controller, candidate] = [
      await as('BOARD_ADMIN'),
      await as('CONTROLLER'),
      await as('CANDIDATE'),
    ];
    seen.length = 0;
    const status = async (url: string, headers: Record<string, string>) =>
      (await inject(app, { url: `/api/v1${url}`, headers })).statusCode;
    expect(await status('/admin/catalog/centres', admin)).toBe(200);
    expect(await status('/admin/catalog/centres', controller)).toBe(403);
    expect(await status('/admin/allocation/runs?examId=E', controller)).toBe(200);
    expect(await status('/admin/allocation/runs?examId=E', admin)).toBe(200);
    expect(await status('/admin/allocation/runs?examId=E', candidate)).toBe(403);
    expect(await status('/admin/admit-cards?examId=E', controller)).toBe(200);
    expect(await status('/admin/admit-cards?examId=E', admin)).toBe(200);
    expect(await status('/admin/admit-cards?examId=E', candidate)).toBe(403);
    expect(await status('/me/admit-card', candidate)).toBe(200);
    expect(await status('/me/admit-card', controller)).toBe(403);
    const hub = { authorization: `Bearer ${await tokenFor(app, 'HUB')}` };
    expect(await status('/hub/sessions/x', hub)).toBe(200);
    expect(await status('/hub/sessions/x', controller)).toBe(403);
    expect(await status('/admin/answer-keys?examId=E', controller)).toBe(200);
    expect(await status('/admin/scoring?examId=E', admin)).toBe(200);
    expect(await status('/admin/answer-keys?examId=E', candidate)).toBe(403);
    expect(await status('/admin/answer-keys?examId=E', hub)).toBe(403);
    expect(await status('/me/marks', candidate)).toBe(200);
    expect(await status('/me/marks', admin)).toBe(403);
    expect(seen.map((s) => (s as { url: string }).url)).toEqual([
      '/admin/catalog/centres',
      '/admin/allocation/runs?examId=E',
      '/admin/allocation/runs?examId=E',
      '/admin/admit-cards?examId=E',
      '/admin/admit-cards?examId=E',
      '/me/admit-card',
      '/hub/sessions/x',
      '/admin/answer-keys?examId=E',
      '/admin/scoring?examId=E',
      '/me/marks',
    ]);
  });

  it('has no test-control API at all when TEST_CONTROL_ENABLED is false', async () => {
    const app = gateway({ TEST_CONTROL_ENABLED: 'false' });
    const admin = { authorization: `Bearer ${await tokenFor(app, 'BOARD_ADMIN')}` };
    expect((await inject(app, { url: '/api/v1/test/clock', headers: admin })).statusCode).toBe(404);
  });

  it('forwards to the service with a signed identity and the same trace, never the client’s own identity headers', async () => {
    const app = gateway();
    const candidate = await tokenFor(app, 'CANDIDATE');
    seen.length = 0;
    const res = await inject(app, {
      method: 'POST',
      url: '/api/v1/echo?x=1',
      headers: {
        authorization: `Bearer ${candidate}`,
        traceparent: TRACE,
        'x-ph-identity': 'forged',
        'x-ph-identity-sig': 'forged',
      },
      payload: { message: 'hi' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ identity: { role: string; candidateId?: string } }>();
    expect(body.identity.role).toBe('CANDIDATE');
    expect(body.identity.candidateId).toBeDefined();
    const forwarded = seen[0] as { url: string; headers: Record<string, string>; body: unknown };
    expect(forwarded.url).toBe('/echo?x=1');
    expect(forwarded.body).toEqual({ message: 'hi' });
    expect(forwarded.headers.authorization).toBeUndefined();
    expect(forwarded.headers.traceparent).toMatch(/^00-4bf92f3577b34da6a3ce929d0e0e4736-/);
    expect(res.headers['x-trace-id']).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
  });

  it('lets anyone check a QR without a login, at most a few times a minute per client (NFR-SEC-006)', async () => {
    const app = gateway({ PUBLIC_CHECK_RATE_LIMIT_PER_MINUTE: '3' });
    const candidate = { authorization: `Bearer ${await tokenFor(app, 'CANDIDATE')}` };
    seen.length = 0;
    const codes = [];
    for (let i = 0; i < 4; i++) {
      codes.push((await inject(app, { url: `/api/v1/public/qr/token${i}` })).statusCode);
    }
    expect(codes).toEqual([200, 200, 200, 429]);
    // A logged-in caller is limited the same way; other routes are not affected by this limit.
    expect((await inject(app, { url: '/api/v1/public/qr/x', headers: candidate })).statusCode).toBe(
      429,
    );
    expect(
      (await inject(app, { url: '/api/v1/me/application', headers: candidate })).statusCode,
    ).toBe(200);
    expect(seen.slice(0, 3).map((s) => (s as { url: string }).url)).toEqual([
      '/public/qr/token0',
      '/public/qr/token1',
      '/public/qr/token2',
    ]);
  });

  it('answers 401 without forwarding when not logged in, and 503 when the service is down', async () => {
    const app = gateway();
    seen.length = 0;
    expect((await inject(app, { url: '/api/v1/echo/1' })).statusCode).toBe(401);
    expect(seen).toEqual([]);
    const down = gateway({ ECHO_URL: 'http://127.0.0.1:1' });
    const token = await tokenFor(down, 'CANDIDATE');
    const res = await inject(down, {
      url: '/api/v1/echo/1',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(503);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('UNAVAILABLE');
  });

  it('serves the web app on its own origin: assets, deep links to index.html, the API untouched', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ph-web-'));
    mkdirSync(path.join(dir, 'assets'));
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>web</title>');
    writeFileSync(path.join(dir, 'assets', 'index-abc.js'), 'console.log(1)');
    writeFileSync(path.join(dir, 'favicon.svg'), '<svg/>');
    try {
      const app = gateway({
        WEB_DIST: dir,
        WEB_CONNECT_SRC: 'http://localhost:8333/, https://files.example.test',
      });
      const html = { accept: 'text/html,application/xhtml+xml' };
      for (const url of ['/', '/login', '/check/abc', '/admin/allocation/runs/1']) {
        const page = await inject(app, { url, headers: html });
        expect(page.statusCode, url).toBe(200);
        expect(page.body).toContain('<title>web</title>');
        expect(page.headers['content-security-policy']).toMatch(/script-src 'self'/);
        // Uploads go straight to the object store's public address, and nowhere else.
        expect(page.headers['content-security-policy']).toContain(
          "connect-src 'self' http://localhost:8333 https://files.example.test;",
        );
        expect(page.headers['cache-control']).toBe('no-cache');
      }
      const asset = await inject(app, { url: '/assets/index-abc.js' });
      expect(asset.statusCode).toBe(200);
      expect(asset.headers['cache-control']).toMatch(/max-age=31536000.*immutable/);
      expect(asset.headers['x-content-type-options']).toBe('nosniff');
      expect((await inject(app, { url: '/favicon.svg' })).statusCode).toBe(200);
      // Not files or pages: a missing asset, an API path, a non-GET.
      expect((await inject(app, { url: '/assets/missing.js' })).statusCode).toBe(404);
      // A path that tries to leave the folder is just another app route: index.html, never the file.
      const escape = await inject(app, { url: '/..%2F..%2Fpackage.json' });
      expect(escape.body).toContain('<title>web</title>');
      const api = await inject(app, { url: '/api/v1/nope', headers: html });
      expect(api.statusCode).toBe(404);
      expect(api.json<{ error: { code: string } }>().error.code).toBe('NOT_FOUND');
      // Routes match without regard to case, so this is the API too, never the app's page.
      const upper = await inject(app, { url: '/API/V1/nope', headers: html });
      expect(upper.statusCode).toBe(404);
      expect(upper.headers['content-type']).toMatch(/json/);
      expect((await inject(app, { method: 'POST', url: '/login' })).statusCode).toBe(404);
      // Serving the app without the object store's origin is a mistake to say out loud at start-up.
      const warned: string[] = [];
      const quiet = createLogger({ service: 'gateway-test', level: 'silent' });
      quiet.warn = (msg: string) => void warned.push(msg);
      gateway({ WEB_DIST: dir }, quiet);
      expect(warned).toEqual([expect.stringMatching(/WEB_CONNECT_SRC is empty/)]);
      warned.length = 0;
      gateway({ WEB_DIST: dir, WEB_CONNECT_SRC: 'http://localhost:8333' }, quiet);
      expect(warned).toEqual([]);
      // Without WEB_DIST the gateway is the API alone.
      expect((await inject(gateway(), { url: '/', headers: html })).statusCode).toBe(404);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
