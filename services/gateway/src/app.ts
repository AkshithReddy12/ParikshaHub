import type { ServerResponse } from 'node:http';
import path from 'node:path';
import {
  HttpError,
  childSpan,
  clockChangeSchema,
  createHttpApp,
  errorBody,
  forbidden,
  formatTraceparent,
  jsonBody,
  signIdentity,
  unauthorized,
  type ClockChange,
  type HealthRegistry,
  type Identity,
  type Role,
} from '@ph/platform';
import express, { type Express, type Request, type RequestHandler } from 'express';
import { rateLimit, type Options as RateLimitOptions } from 'express-rate-limit';
import { createProxyMiddleware } from 'http-proxy-middleware';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { RedisStore, type RedisReply } from 'rate-limit-redis';
import { z } from 'zod';
import type { GatewayConfig } from './config.js';
import { allows, upstreamRoutes, type Access } from './routes.js';
import type { Sessions } from './sessions.js';

/** The platform clock as the test-control API sees it (RedisClock in production code). */
export interface ClockControl {
  describe(): unknown;
  change(change: ClockChange): Promise<unknown>;
}

export interface GatewayDeps {
  readonly config: GatewayConfig;
  readonly logger: Logger;
  readonly sessions: Sessions;
  readonly health?: HealthRegistry;
  /** Required for the test-control clock endpoints. */
  readonly clock?: ClockControl;
  /** Shared rate-limit counters across gateway replicas; in-memory when absent (tests). */
  readonly redis?: Redis;
  /** Key prefix for the shared counters (tests use their own). */
  readonly rateLimitPrefix?: string;
  readonly fetch?: typeof fetch;
}

type Who = Omit<Identity, 'iat'>;

declare global {
  // Express's own extension point for request properties.
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Who is calling, from the bearer token; set for every API route. */
      caller?: Who;
    }
  }
}

const API = '/api/v1';
const loginBody = z.object({
  username: z.string().min(1).max(100),
  password: z.string().min(1).max(200),
});
const registerBody = z.object({
  username: z
    .string()
    .min(4)
    .max(64)
    .regex(/^[a-z0-9._-]+$/i, 'letters, digits, dot, dash or underscore')
    .refine((u) => !u.toLowerCase().startsWith('demo.'), 'demo.* names are reserved'),
  password: z.string().min(10).max(200),
});
const SIMULATORS = ['payment', 'sms', 'whatsapp', 'hub', 'department'] as const;
const MINUTE = 60_000;
const UPSTREAM_TIMEOUT_MS = 30_000;

const bearer = (req: Request): string | undefined => {
  const header = req.get('authorization');
  return header?.startsWith('Bearer ') ? header.slice(7).trim() || undefined : undefined;
};

/** Headers a client may not send upstream: they carry identity the gateway alone asserts. */
const STRIPPED = /^(authorization|cookie|x-ph-.*|traceparent|tracestate)$/i;

export function buildGateway(deps: GatewayDeps): Express {
  const { config, logger, sessions } = deps;

  const limiter = (name: string, limit: number): RequestHandler => {
    const options: Partial<RateLimitOptions> = {
      windowMs: MINUTE,
      limit,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      handler: (_req, _res, next) => {
        next(new HttpError(429, 'RATE_LIMITED', `Too many requests; at most ${limit} a minute`));
      },
    };
    if (deps.redis) {
      const redis = deps.redis;
      options.store = new RedisStore({
        prefix: `${deps.rateLimitPrefix ?? 'ph:ratelimit:'}${name}:`,
        sendCommand: (command: string, ...args: string[]) =>
          redis.call(command, ...args) as Promise<RedisReply>,
      });
    }
    return rateLimit(options);
  };

  const guard = (req: Request, access: Access): Who | undefined => {
    if (access === 'public') return req.caller;
    if (!req.caller) throw unauthorized();
    if (!allows(access, req.caller.role)) throw forbidden();
    return req.caller;
  };

  return createHttpApp(
    {
      logger,
      trustProxy: config.TRUST_PROXY,
      ...(deps.health ? { health: deps.health } : {}),
    },
    (app) => {
      app.use(API, limiter('api', config.RATE_LIMIT_PER_MINUTE));

      // Tokens and credentials must never be cached by a browser or proxy.
      app.use(`${API}/auth`, (_req, res, next) => {
        res.set('cache-control', 'no-store');
        next();
      });

      // Who is calling: from the bearer token, for every API route. Routes decide what to require.
      app.use(API, async (req, _res, next) => {
        const token = bearer(req);
        if (token) {
          const caller = await sessions.identify(token);
          if (caller) req.caller = caller;
        }
        next();
      });

      // -------------------------------------------------------------- Auth
      app.post(
        `${API}/auth/login`,
        limiter('login', config.LOGIN_RATE_LIMIT_PER_MINUTE),
        ...jsonBody,
        async (req, res) => {
          const { username, password } = loginBody.parse(req.body);
          const issued = await sessions.login(username, password);
          if (!issued)
            throw new HttpError(401, 'INVALID_CREDENTIALS', 'Wrong username or password');
          logger.info({ role: issued.role }, 'login');
          res.json({
            token: issued.token,
            role: issued.role,
            expiresAt: issued.expiresAt.toISOString(),
          });
        },
      );

      app.post(
        `${API}/auth/register`,
        limiter('register', config.LOGIN_RATE_LIMIT_PER_MINUTE),
        ...jsonBody,
        async (req, res) => {
          const { username, password } = registerBody.parse(req.body);
          const issued = await sessions.register(username, password);
          if (!issued) throw new HttpError(409, 'USERNAME_TAKEN', 'That username is taken');
          logger.info({ role: issued.role }, 'registered');
          res.status(201).json({
            token: issued.token,
            role: issued.role,
            expiresAt: issued.expiresAt.toISOString(),
          });
        },
      );

      app.post(`${API}/auth/logout`, async (req, res) => {
        guard(req, 'authenticated');
        await sessions.logout(bearer(req)!);
        res.status(204).end();
      });

      // -------------------------------------------------------------- Test control
      if (config.TEST_CONTROL_ENABLED) {
        const admin: readonly Role[] = ['BOARD_ADMIN'];
        const clock = deps.clock;
        const needClock = () => {
          if (!clock) throw new HttpError(503, 'UNAVAILABLE', 'Clock control is not configured');
          return clock;
        };
        app.get(`${API}/test/clock`, (req, res) => {
          guard(req, admin);
          res.json(needClock().describe());
        });
        app.put(`${API}/test/clock`, ...jsonBody, async (req, res) => {
          const caller = guard(req, admin)!;
          const c = needClock();
          const change = clockChangeSchema.parse(req.body);
          await c.change(change);
          logger.info({ userId: caller.userId, action: 'test.clock', change }, 'audit');
          res.json(c.describe());
        });
        /** Forwards a control call to a simulator (its /control API is not reachable from outside). */
        const toSimulator = async (
          req: Request,
          method: 'GET' | 'PUT' | 'POST',
          path: string,
          action: string,
        ) => {
          const caller = guard(req, admin)!;
          const simulator = z.enum(SIMULATORS).parse(req.params.simulator);
          const base =
            config[
              `SIMULATOR_URL_${simulator.toUpperCase()}` as `SIMULATOR_URL_${Uppercase<typeof simulator>}`
            ];
          if (!base) {
            throw new HttpError(503, 'UNAVAILABLE', `The ${simulator} simulator is not running`);
          }
          const response = await (deps.fetch ?? fetch)(`${base}/control/${path}`, {
            method,
            headers: {
              'content-type': 'application/json',
              traceparent: formatTraceparent(childSpan(req.trace)),
            },
            ...(method === 'GET' ? {} : { body: JSON.stringify(req.body ?? {}) }),
            signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
          });
          if (!response.ok) {
            throw new HttpError(
              502,
              'UPSTREAM_FAILED',
              `${simulator} simulator answered ${response.status}`,
            );
          }
          if (method !== 'GET') {
            logger.info({ userId: caller.userId, action, simulator }, 'audit');
          }
          const body: unknown = await response.json();
          return body;
        };
        app.put(`${API}/test/faults/:simulator`, ...jsonBody, async (req, res) => {
          res.json(await toSimulator(req, 'PUT', 'faults', 'test.faults'));
        });
        app.get(`${API}/test/simulators/:simulator/state`, async (req, res) => {
          res.json(await toSimulator(req, 'GET', 'state', 'test.state'));
        });
        app.post(`${API}/test/simulators/:simulator/:action`, ...jsonBody, async (req, res) => {
          const action = z.enum(['release', 'reset']).parse(req.params.action);
          res.json(await toSimulator(req, 'POST', action, `test.${action}`));
        });
      }

      // -------------------------------------------------------------- Upstream services
      for (const route of upstreamRoutes(config)) {
        const authorize: RequestHandler = (req, _res, next) => {
          guard(req, route.access);
          if (!route.upstream) {
            throw new HttpError(503, 'UNAVAILABLE', 'This service is not running');
          }
          next();
        };
        const proxy = createProxyMiddleware<Request, ServerResponse>({
          target: route.upstream ?? 'http://127.0.0.1:9',
          proxyTimeout: UPSTREAM_TIMEOUT_MS,
          // The path after /api/v1, query string included: /api/v1/echo/1?x → /echo/1?x.
          pathRewrite: (_path, req) => req.originalUrl.slice(API.length),
          on: {
            proxyReq: (proxyReq, req) => {
              for (const name of proxyReq.getHeaderNames()) {
                if (STRIPPED.test(name)) proxyReq.removeHeader(name);
              }
              proxyReq.setHeader('traceparent', formatTraceparent(childSpan(req.trace)));
              if (req.caller) {
                const signed = signIdentity(req.caller, config.INTERNAL_IDENTITY_SECRET);
                for (const [name, value] of Object.entries(signed)) proxyReq.setHeader(name, value);
              }
            },
            error: (err, req, res) => {
              logger.warn({ err, upstream: route.prefix }, 'upstream unavailable');
              if ('headersSent' in res && !res.headersSent) {
                res.writeHead(503, { 'content-type': 'application/json' });
                res.end(JSON.stringify(errorBody(req.trace, 'UNAVAILABLE', 'Service unavailable')));
              }
            },
          },
        });
        const limits = route.rateLimitPerMinute
          ? [limiter(`route${route.prefix.replaceAll('/', ':')}`, route.rateLimitPerMinute)]
          : [];
        app.use(`${API}${route.prefix}`, ...limits, authorize, proxy);
      }

      // -------------------------------------------------------------- Web app (apps/web)
      if (config.WEB_DIST) {
        // Without the object store's origin the page's CSP blocks the browser's direct uploads, and the person only
        // sees "could not be uploaded"; say so at start-up instead.
        if (config.WEB_CONNECT_SRC.length === 0)
          logger.warn(
            'WEB_DIST is set but WEB_CONNECT_SRC is empty: browser uploads to the object store will be blocked by the CSP',
          );
        serveWebApp(app, config.WEB_DIST, config.WEB_CONNECT_SRC);
      }
    },
  );
}

/**
 * The built web app, on the API's own origin (no CORS). Hashed assets are cached for a year; any other GET that is
 * not an API path and asks for HTML gets index.html, so the browser's router can show deep links. Pages carry a
 * strict Content-Security-Policy: scripts, styles and API calls from this origin only.
 */
const csp = (connect: readonly string[]) =>
  [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data: blob:",
    ["connect-src 'self'", ...connect].join(' '),
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');

function serveWebApp(app: Express, dir: string, connect: readonly string[]): void {
  const CSP = csp(connect);
  const root = path.resolve(dir);
  app.use(
    '/assets',
    express.static(path.join(root, 'assets'), {
      immutable: true,
      maxAge: '365d',
      setHeaders: (res) => res.setHeader('x-content-type-options', 'nosniff'),
      fallthrough: true,
      index: false,
    }),
  );
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    // Express matches routes without regard to case, so /API/v1 is the API too.
    const lower = req.path.toLowerCase();
    if (lower === API || lower.startsWith(`${API}/`) || lower.startsWith('/assets/')) {
      return next();
    }
    // A static file at the top (favicon.svg, robots.txt), else the app's page for any route it may own.
    const file = path.join(root, path.normalize(req.path));
    const isTopLevelFile = /^\/[\w.-]+\.\w+$/.test(req.path) && file.startsWith(root);
    if (!isTopLevelFile && !req.accepts('html')) return next();
    res.set({
      'content-security-policy': CSP,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cache-control': 'no-cache',
    });
    res.sendFile(isTopLevelFile ? file : path.join(root, 'index.html'), (err) => {
      if (err && !res.headersSent) next();
    });
  });
}
