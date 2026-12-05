import { randomUUID } from 'node:crypto';
import {
  createHttpApp,
  currentTrace,
  jsonBody,
  notFound,
  requireIdentity,
  type Clock,
  type HealthRegistry,
  type Identity,
} from '@ph/platform';
import type { Outbox } from '@ph/platform/events';
import { type Handler } from '@ph/platform/events';
import { and, eq } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Express } from 'express';
import type { Logger } from 'pino';
import { z } from 'zod';
import { echo, type tables } from './schema.js';

export type EchoDb = NodePgDatabase<typeof tables>;

export const ECHO_RECORDED = 'EchoRecorded';

export interface EchoDeps {
  readonly db: EchoDb;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly identitySecret: string;
  readonly outbox: Outbox;
  readonly health?: HealthRegistry;
  /** Called after a commit that wrote outbox rows, to publish without waiting for the next poll. */
  readonly onCommitted?: () => void;
}

const body = z.object({ message: z.string().min(1).max(500) });

export function buildEcho(deps: EchoDeps): Express {
  const authenticated = requireIdentity(deps.identitySecret);
  return createHttpApp(
    { logger: deps.logger, ...(deps.health ? { health: deps.health } : {}) },
    (app) => {
      app.post('/echo', authenticated, ...jsonBody, async (req, res) => {
        const { message } = body.parse(req.body);
        const caller = req.identity as Identity;
        const id = randomUUID();
        await deps.db.transaction(async (tx) => {
          await tx.insert(echo).values({
            id,
            ownerId: caller.userId,
            message,
            traceId: req.trace.traceId,
            createdAt: deps.clock.now(),
          });
          await deps.outbox.add(tx, {
            type: ECHO_RECORDED,
            schemaVersion: '1.0',
            aggregate: { type: 'Echo', id, version: 1 },
            payload: { echoId: id },
          });
        });
        deps.onCommitted?.();
        res.status(201).json({ id });
      });

      app.get('/echo/:id', authenticated, async (req, res) => {
        const id = z.uuid().safeParse(req.params.id);
        if (!id.success) throw notFound();
        const caller = req.identity as Identity;
        // Owner check in the query: another user's echo is indistinguishable from a missing one (invariant 10).
        const [row] = await deps.db
          .select()
          .from(echo)
          .where(and(eq(echo.id, id.data), eq(echo.ownerId, caller.userId)));
        if (!row) throw notFound();
        res.json({
          id: row.id,
          message: row.message,
          traceId: row.traceId,
          processedAt: row.processedAt?.toISOString() ?? null,
          processedTraceId: row.processedTraceId,
        });
      });
    },
  );
}

/** The consumer side: marks the echo processed, recording the trace it arrived with. */
export const markProcessed =
  (clock: Clock): Handler =>
  async (envelope, { tx }) => {
    const { echoId } = z.object({ echoId: z.uuid() }).parse(envelope.payload);
    await tx
      .update(echo)
      .set({ processedAt: clock.now(), processedTraceId: currentTrace()?.traceId ?? null })
      .where(eq(echo.id, echoId));
  };
