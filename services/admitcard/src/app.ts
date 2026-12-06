import {
  HttpError,
  createHttpApp,
  idempotent,
  jsonBody,
  requireIdempotencyKey,
  requireIdentity,
  type Clock,
  type HealthRegistry,
  type Identity,
} from '@ph/platform';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { Express, Request } from 'express';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { AdmitCardDatabase } from './cards.js';
import { qrToken } from './render.js';
import { admitCard, cardCandidate, cardJob, cardRelease, cardSeat, cardVenue } from './schema.js';
import type { CardStore } from './storage.js';

export interface AdmitCardDeps {
  readonly db: AdmitCardDatabase['db'];
  readonly clock: Clock;
  readonly logger: Logger;
  readonly identitySecret: string;
  /** Recomputes the QR token of the candidate's own card (the one printed on it), for the public check. */
  readonly qrSecret?: string;
  readonly store: CardStore;
  readonly health?: HealthRegistry;
  /** Called after a release commits: the reconciler queues the cards now rather than at its next tick. */
  readonly onReleased?: () => void;
}

/** Download links live 5 minutes (openapi.yaml). */
const DOWNLOAD_TTL_SECONDS = 300;

const releaseBody = z.object({ examId: z.string().min(1).max(64) });

/** The admit-card API (openapi.yaml, Admit card and Admin). */
export function buildAdmitCard(deps: AdmitCardDeps): Express {
  const { db, clock } = deps;
  const controller = requireIdentity(deps.identitySecret, ['CONTROLLER']);
  const reader = requireIdentity(deps.identitySecret, ['CONTROLLER', 'BOARD_ADMIN']);
  const candidate = requireIdentity(deps.identitySecret, ['CANDIDATE']);
  const identity = (req: Request) => req.identity as Identity;
  // Invariant 10: the candidate is always the one in the session, never one named in the request.
  const candidateOf = (req: Request) => {
    const id = identity(req).candidateId;
    if (!id) throw new HttpError(403, 'NOT_A_CANDIDATE', 'This session has no candidate');
    return id;
  };

  /** The candidate's current card (not superseded or withdrawn), if any. */
  const currentCard = async (candidateId: string) =>
    (
      await db
        .select()
        .from(admitCard)
        .where(eq(admitCard.candidateId, candidateId))
        .orderBy(desc(admitCard.version))
        .limit(1)
    )[0];

  /**
   * What the candidate is shown for a card (invariant 8, FR-CARD-001A, FR-CARD-007). A card printed for a seat that has
   * since changed or been withdrawn, or from an older application or photo, is out of date: shown as SUPERSEDED (or
   * WITHDRAWN when the seat is gone) and never downloaded. Its replacement is issued by the reissue flow (Scenario 5).
   */
  const shownStatus = async (card: typeof admitCard.$inferSelect) => {
    const [seat] = await db
      .select()
      .from(cardSeat)
      .where(eq(cardSeat.candidateId, card.candidateId));
    if (!seat?.active) return 'WITHDRAWN';
    const [subject] = await db
      .select({ version: cardCandidate.version, photoVersion: cardCandidate.photoVersion })
      .from(cardCandidate)
      .where(eq(cardCandidate.candidateId, card.candidateId));
    const current =
      seat.allocationVersion === card.allocationVersion &&
      seat.centreShiftId === card.centreShiftId &&
      subject?.version === card.candidateVersion &&
      subject.photoVersion === card.photoVersion;
    return current ? card.status : 'SUPERSEDED';
  };

  return createHttpApp(
    { logger: deps.logger, ...(deps.health ? { health: deps.health } : {}) },
    (app) => {
      // Starts bulk generation: every seated candidate gets a card job; calling again only fills gaps.
      app.post('/admin/admit-cards/release', controller, ...jsonBody, async (req, res) => {
        const input = releaseBody.parse(req.body);
        const key = requireIdempotencyKey(req.get('idempotency-key'));
        const result = await db.transaction((tx) =>
          idempotent(
            tx,
            { scope: `admitcard:${identity(req).userId}`, key, request: input, clock },
            async () => {
              await tx
                .insert(cardRelease)
                .values({
                  examId: input.examId,
                  releasedAt: clock.now(),
                  releasedBy: identity(req).userId,
                })
                .onConflictDoNothing();
              const [release] = await tx
                .select()
                .from(cardRelease)
                .where(eq(cardRelease.examId, input.examId));
              return {
                statusCode: 202,
                body: { examId: input.examId, releasedAt: release!.releasedAt.toISOString() },
              };
            },
          ),
        );
        deps.onReleased?.();
        res.status(result.statusCode).json(result.body);
      });

      // Progress of a release: seated candidates and cards by status.
      app.get('/admin/admit-cards', reader, async (req, res) => {
        const examId = z.string().min(1).parse(req.query.examId);
        const [seated] = await db
          .select({ n: sql<number>`count(*)::int` })
          .from(cardSeat)
          .where(and(eq(cardSeat.examId, examId), eq(cardSeat.active, true)));
        const byStatus = await db
          .select({ status: admitCard.status, n: sql<number>`count(*)::int` })
          .from(admitCard)
          .where(eq(admitCard.examId, examId))
          .groupBy(admitCard.status);
        const [release] = await db.select().from(cardRelease).where(eq(cardRelease.examId, examId));
        const cards = Object.fromEntries(byStatus.map((r) => [r.status, r.n]));
        res.json({
          examId,
          releasedAt: release?.releasedAt.toISOString() ?? null,
          seated: seated?.n ?? 0,
          // Cards that could not be drawn (bad photo): seated candidates with no card until a new photo arrives.
          failed: cards.FAILED ?? 0,
          cards,
        });
      });

      app.get('/me/admit-card', candidate, async (req, res) => {
        const candidateId = candidateOf(req);
        const card = await currentCard(candidateId);
        if (!card) {
          const [seat] = await db
            .select()
            .from(cardSeat)
            .where(eq(cardSeat.candidateId, candidateId));
          res.json({ status: seat?.active ? 'PENDING' : 'NOT_ALLOCATED', queuePosition: null });
          return;
        }
        const [venue] = await db
          .select()
          .from(cardVenue)
          .where(eq(cardVenue.centreShiftId, card.centreShiftId));
        const [job] = await db
          .select({ priority: cardJob.priority })
          .from(cardJob)
          .where(and(eq(cardJob.candidateId, candidateId), eq(cardJob.cardVersion, card.version)));
        const status = await shownStatus(card);
        res.json({
          status,
          version: card.version,
          // The queue position read model comes with Scenario 6.
          queuePosition: null,
          ...(job ? { priority: job.priority } : {}),
          ...(venue ? { centre: venue.venue.name, shift: venue.shiftId } : {}),
          // The token in the card's own QR code (only the card's owner sees it here), for GET /public/qr/{token}.
          ...(status === 'READY' && deps.qrSecret
            ? { qrToken: qrToken(deps.qrSecret, candidateId, card.version) }
            : {}),
          updatedAt: (card.generatedAt ?? card.startedAt ?? card.queuedAt).toISOString(),
        });
      });

      app.post('/me/admit-card/download', candidate, async (req, res) => {
        const card = await currentCard(candidateOf(req));
        const status = card ? await shownStatus(card) : 'PENDING';
        if (!card || status !== 'READY' || !card.objectKey) {
          res.status(409).json({
            error: { code: 'CARD_NOT_READY', message: 'Your admit card is not ready yet' },
            status,
          });
          return;
        }
        const url = await deps.store.presignCard(
          card.objectKey,
          DOWNLOAD_TTL_SECONDS,
          `admit-card-v${card.version}.pdf`,
        );
        res.json({
          url,
          version: card.version,
          expiresAt: new Date(clock.now().getTime() + DOWNLOAD_TTL_SECONDS * 1000).toISOString(),
        });
      });
    },
  );
}
