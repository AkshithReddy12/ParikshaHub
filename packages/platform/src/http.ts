import { createServer, type Server } from 'node:http';
import express, {
  type ErrorRequestHandler,
  type Express,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import type { Logger } from 'pino';
import { ZodError } from 'zod';
import type { HealthRegistry } from './health.js';
import { verifyIdentity, type Identity, type Role } from './identity.js';
import {
  continueTrace,
  enterTrace,
  formatTraceparent,
  runWithTrace,
  type TraceContext,
} from './trace.js';

/** An error with an HTTP status and a stable code for the API's error format. */
export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details?: readonly object[],
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export const unauthorized = (): HttpError => new HttpError(401, 'UNAUTHORIZED', 'Log in first');
export const forbidden = (): HttpError =>
  new HttpError(403, 'FORBIDDEN', 'Your role cannot do this');
export const notFound = (): HttpError => new HttpError(404, 'NOT_FOUND', 'Not found');

declare global {
  // Express's own extension point for request properties.
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** The request's trace, set before any route runs. */
      trace: TraceContext;
      /** Set by `requireIdentity`. */
      identity?: Identity;
    }
  }
}

export interface HttpAppOptions {
  readonly logger: Logger;
  readonly health?: HealthRegistry;
  /**
   * Behind exactly one reverse proxy (Caddy on the demo): the client address is the last X-Forwarded-For entry,
   * the one that proxy appended. Entries a client sends itself come before it and are ignored.
   */
  readonly trustProxy?: boolean;
}

export const errorBody = (
  trace: TraceContext | undefined,
  code: string,
  message: string,
  details?: readonly object[],
): { error: Record<string, unknown> } => ({
  error: { code, message, traceId: trace?.traceId ?? '', ...(details ? { details } : {}) },
});

/** Sends the API's error format. */
export function sendError(req: Request, res: Response, error: HttpError): void {
  res.status(error.statusCode).json(errorBody(req.trace, error.code, error.message, error.details));
}

/**
 * JSON body parsing (1 MB limit) for the routes that need it. Parsing finishes in stream callbacks, so the request's
 * trace is entered again afterwards rather than trusting the async context to survive them.
 */
export const jsonBody: RequestHandler[] = [
  express.json({ limit: '1mb' }),
  (req, _res, next) => {
    enterTrace(req.trace);
    next();
  },
];

/**
 * An Express app with the API's cross-cutting rules: W3C trace continued from `traceparent` and returned as
 * `traceparent` / `X-Trace-Id`, one error format, a log line per request, `/healthz` and `/readyz`.
 * `routes` adds the app's own routes; the not-found and error handlers go after them.
 */
export function createHttpApp(options: HttpAppOptions, routes: (app: Express) => void): Express {
  const { logger } = options;
  const app = express();
  app.disable('x-powered-by');
  // One hop, never `true`: trusting every hop would take the client's own leftmost entry as its address.
  app.set('trust proxy', options.trustProxy ? 1 : false);

  app.use((req, res, next) => {
    const trace = continueTrace(req.get('traceparent'));
    req.trace = trace;
    enterTrace(trace);
    res.setHeader('traceparent', formatTraceparent(trace));
    res.setHeader('x-trace-id', trace.traceId);
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      const route = req.route as { path?: string } | undefined;
      runWithTrace(trace, () =>
        logger.info(
          {
            method: req.method,
            route: route?.path ? `${req.baseUrl}${route.path}` : 'unmatched',
            status: res.statusCode,
            ms: Number((process.hrtime.bigint() - started) / 1_000_000n),
          },
          'request',
        ),
      );
    });
    next();
  });

  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok' });
  });
  if (options.health) {
    const health = options.health;
    app.get('/readyz', async (_req, res) => {
      const report = await health.readiness();
      res.status(report.status === 'ok' ? 200 : 503).json(report);
    });
  }

  routes(app);

  app.use((req, res) => {
    sendError(req, res, notFound());
  });

  const onError: ErrorRequestHandler = (err: unknown, req, res, next) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    if (err instanceof HttpError) return sendError(req, res, err);
    if (err instanceof ZodError) {
      const details = err.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
      return sendError(
        req,
        res,
        new HttpError(422, 'VALIDATION_FAILED', 'Invalid request', details),
      );
    }
    const status = (err as { status?: number }).status;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      // body-parser's client errors: bad JSON, body too large, unsupported charset.
      return sendError(req, res, new HttpError(status, 'BAD_REQUEST', (err as Error).message));
    }
    runWithTrace(req.trace, () => logger.error({ err }, 'unhandled error'));
    return sendError(req, res, new HttpError(500, 'INTERNAL', 'Something went wrong'));
  };
  app.use(onError);
  return app;
}

/** Starts an HTTP server for `app`; resolves once it is listening. */
export async function listen(app: Express, port: number, host = '0.0.0.0'): Promise<Server> {
  const server = createServer(app);
  // Longer than a typical load balancer idle timeout, so the proxy closes idle connections first.
  server.keepAliveTimeout = 65_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  return server;
}

/** Stops accepting connections and waits for in-flight requests to finish. */
export async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
    server.closeIdleConnections();
  });
}

/**
 * For services behind the gateway: reads the gateway-signed identity, or answers 401. With `roles`, also answers 403
 * for any other role. The gateway checks roles too; this is the second, independent check (defence in depth).
 */
export function requireIdentity(secret: string, roles?: readonly Role[]): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    const identity = verifyIdentity(req.headers, secret);
    if (!identity) return next(unauthorized());
    if (roles && !roles.includes(identity.role)) return next(forbidden());
    req.identity = identity;
    next();
  };
}
