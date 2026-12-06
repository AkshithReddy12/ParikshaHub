import {
  HttpError,
  createHttpApp,
  requireIdentity,
  type Clock,
  type HealthRegistry,
  type Identity,
} from '@ph/platform';
import { and, asc, desc, eq, inArray, isNull, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Express, Request } from 'express';
import type { Logger } from 'pino';
import { z } from 'zod';
import { notification, opsAlert, opsAlertSheet, type tables } from './schema.js';

export interface NotificationDeps {
  readonly db: NodePgDatabase<typeof tables>;
  readonly logger: Logger;
  readonly clock: Clock;
  readonly identitySecret: string;
  readonly health?: HealthRegistry;
}

const alertQuery = z.object({
  status: z.enum(['OPEN', 'RESOLVED']).optional(),
  hubId: z.string().min(1).max(64).optional(),
  batchId: z.string().min(1).max(128).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

type AlertRow = typeof opsAlert.$inferSelect;
type AlertSheetRow = typeof opsAlertSheet.$inferSelect;

const alertView = (a: AlertRow, sheets: AlertSheetRow[]) => ({
  id: a.id,
  kind: a.kind,
  hubId: a.hubId,
  batchId: a.batchId,
  status: a.status,
  openSheets: sheets.filter((s) => !s.resolvedAt).length,
  sheets: sheets.map((s) => ({
    sheetId: s.sheetId,
    scanNo: s.scanNo,
    sheetKey: s.sheetKey,
    reason: s.reason,
    objectKey: s.objectKey,
    quarantinedAt: s.quarantinedAt.toISOString(),
    resolvedAt: s.resolvedAt?.toISOString() ?? null,
  })),
  openedAt: a.openedAt.toISOString(),
  updatedAt: a.updatedAt.toISOString(),
  resolvedAt: a.resolvedAt?.toISOString() ?? null,
  acknowledgedBy: a.acknowledgedBy,
  acknowledgedAt: a.acknowledgedAt?.toISOString() ?? null,
});

/**
 * The notification admin API: a candidate's notifications (support and the Scenario 3 check), and operator alerts
 * (Scenario 16) with their acknowledgement.
 */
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

      const sheetsOf = async (alertIds: string[]) => {
        const byAlert = new Map<string, AlertSheetRow[]>();
        if (!alertIds.length) return byAlert;
        const rows = await deps.db
          .select()
          .from(opsAlertSheet)
          .where(inArray(opsAlertSheet.alertId, alertIds))
          .orderBy(asc(opsAlertSheet.quarantinedAt), asc(opsAlertSheet.sheetKey));
        for (const r of rows) byAlert.set(r.alertId, [...(byAlert.get(r.alertId) ?? []), r]);
        return byAlert;
      };

      // Newest first. Open alerts are the operator's work list: GET /admin/alerts?status=OPEN.
      app.get('/admin/alerts', reader, async (req, res) => {
        const q = alertQuery.parse(req.query);
        const where: SQL[] = [];
        if (q.status) where.push(eq(opsAlert.status, q.status));
        if (q.hubId) where.push(eq(opsAlert.hubId, q.hubId));
        if (q.batchId) where.push(eq(opsAlert.batchId, q.batchId));
        const alerts = await deps.db
          .select()
          .from(opsAlert)
          .where(and(...where))
          .orderBy(desc(opsAlert.openedAt), asc(opsAlert.id))
          .limit(q.limit);
        const sheets = await sheetsOf(alerts.map((a) => a.id));
        res.json({ items: alerts.map((a) => alertView(a, sheets.get(a.id) ?? [])) });
      });

      // Someone is on it. Acknowledging twice keeps the first; a sheet added later clears it (it is news again).
      app.post('/admin/alerts/:alertId/ack', reader, async (req: Request, res) => {
        const { alertId } = z.object({ alertId: z.uuid() }).parse(req.params);
        const { userId } = req.identity as Identity;
        await deps.db
          .update(opsAlert)
          .set({ acknowledgedBy: userId, acknowledgedAt: deps.clock.now() })
          .where(and(eq(opsAlert.id, alertId), isNull(opsAlert.acknowledgedAt)));
        const [alert] = await deps.db.select().from(opsAlert).where(eq(opsAlert.id, alertId));
        if (!alert) throw new HttpError(404, 'ALERT_NOT_FOUND', 'No such alert');
        const sheets = await sheetsOf([alert.id]);
        res.json(alertView(alert, sheets.get(alert.id) ?? []));
      });
    },
  );
}
