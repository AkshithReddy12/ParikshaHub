import { createHttpApp, requireIdentity, type HealthRegistry } from '@ph/platform';
import { asc, eq } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Express } from 'express';
import type { Logger } from 'pino';
import { z } from 'zod';
import { notification, type tables } from './schema.js';

export interface NotificationDeps {
  readonly db: NodePgDatabase<typeof tables>;
  readonly logger: Logger;
  readonly identitySecret: string;
  readonly health?: HealthRegistry;
}

/** The notification admin API: a candidate's notifications, for support and the Scenario 3 check. */
export function buildNotification(deps: NotificationDeps): Express {
  const reader = requireIdentity(deps.identitySecret, ['CONTROLLER', 'BOARD_ADMIN']);
  return createHttpApp(
    { logger: deps.logger, ...(deps.health ? { health: deps.health } : {}) },
    (app) => {
      app.get('/admin/notifications', reader, async (req, res) => {
        const { candidateId } = z.object({ candidateId: z.uuid() }).parse(req.query);
        const rows = await deps.db
          .select()
          .from(notification)
          .where(eq(notification.candidateId, candidateId))
          .orderBy(asc(notification.createdAt), asc(notification.id))
          .limit(200);
        res.json({
          items: rows.map((r) => ({
            id: r.id,
            type: r.type,
            sourceVersion: r.sourceVersion,
            channel: r.channel,
            data: r.templateData,
            createdAt: r.createdAt.toISOString(),
          })),
        });
      });
    },
  );
}
