import { createHash } from 'node:crypto';
import { createHttpApp, type HealthRegistry } from '@ph/platform';
import { eq } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Express } from 'express';
import type { Logger } from 'pino';
import type { QrCache } from './cache.js';
import { rmQr, type tables } from './schema.js';

export interface PublicReadDeps {
  readonly db: NodePgDatabase<typeof tables>;
  readonly logger: Logger;
  readonly cache: QrCache;
  /** How long an answer is cached. Bounds how late a check can see an invalidation if a cache drop is missed. */
  readonly cacheTtlSeconds?: number;
  readonly health?: HealthRegistry;
}

/** The QR check answer (openapi.yaml `QrCheck`): FR-CARD-010 fields only. */
export interface QrCheck {
  readonly valid: boolean;
  readonly status: 'VALID' | 'SUPERSEDED' | 'WITHDRAWN' | 'UNKNOWN';
  readonly cardVersion?: number;
  readonly maskedName?: string;
  readonly centre?: string;
  readonly shift?: string;
}

const UNKNOWN: QrCheck = { valid: false, status: 'UNKNOWN' };

/** The token printed in the QR code (`PHCARD1:{token}`): the prefix is optional here. */
const TOKEN = /^(?:PHCARD1:)?([A-Za-z0-9_-]{43})$/;

/** The public read API (openapi.yaml, Public). No login; the gateway rate-limits it (NFR-SEC-006). */
export function buildPublicRead(deps: PublicReadDeps): Express {
  const ttl = deps.cacheTtlSeconds ?? 10;
  return createHttpApp(
    { logger: deps.logger, ...(deps.health ? { health: deps.health } : {}) },
    (app) => {
      app.get('/public/qr/:token', async (req, res) => {
        res.set('cache-control', 'no-store');
        const token = TOKEN.exec(String(req.params.token))?.[1];
        // A malformed token gets the same answer as an unknown one.
        if (!token) {
          res.json(UNKNOWN);
          return;
        }
        const hash = createHash('sha256').update(token).digest();
        const key = hash.toString('hex');
        const cached = await deps.cache.get(key);
        if (cached) {
          res.type('application/json').send(cached);
          return;
        }
        const [row] = await deps.db.select().from(rmQr).where(eq(rmQr.tokenHash, hash));
        const body: QrCheck = row
          ? {
              valid: row.status === 'VALID',
              status: row.status,
              cardVersion: row.cardVersion,
              ...(row.maskedName ? { maskedName: row.maskedName } : {}),
              ...(row.centre ? { centre: row.centre } : {}),
              ...(row.shift ? { shift: row.shift } : {}),
            }
          : UNKNOWN;
        const json = JSON.stringify(body);
        await deps.cache.set(key, json, ttl);
        res.type('application/json').send(json);
      });
    },
  );
}
