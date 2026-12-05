import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { Clock } from './clock.js';
import { idempotencyKey } from './events/tables.js';
import type { Tx } from './events/outbox.js';
import { HttpError } from './http.js';

export interface IdempotentResponse<B = unknown> {
  readonly statusCode: number;
  readonly body: B;
}

const MAX_KEY_LENGTH = 128;

/** Reads the `Idempotency-Key` header, or answers 400 without one (openapi.yaml cross-cutting rules). */
export function requireIdempotencyKey(header: string | undefined): string {
  const key = header?.trim();
  if (!key || key.length > MAX_KEY_LENGTH) {
    throw new HttpError(
      400,
      'IDEMPOTENCY_KEY_REQUIRED',
      'Send an Idempotency-Key header (at most 128 characters)',
    );
  }
  return key;
}

const hashRequest = (request: unknown): Buffer =>
  createHash('sha256')
    .update(JSON.stringify(request ?? null))
    .digest();

/**
 * Runs `handler` once per (scope, key), inside the caller's transaction `tx`:
 * - first time: runs it and stores its response in the same transaction (an error rolls both back, so a failed
 *   request can be retried with the same key);
 * - repeat with the same request: returns the stored response without running it;
 * - same key, different request: 422 IDEMPOTENCY_KEY_REUSED.
 * Two concurrent requests with one key serialise on the key's row; the second sees the first's stored response.
 */
export async function idempotent<B>(
  tx: Tx,
  options: { scope: string; key: string; request: unknown; clock: Clock },
  handler: () => Promise<IdempotentResponse<B>>,
): Promise<IdempotentResponse<B>> {
  const requestHash = hashRequest(options.request);
  const claimed = await tx
    .insert(idempotencyKey)
    .values({
      scope: options.scope,
      key: options.key,
      requestHash,
      statusCode: 0,
      body: {},
      createdAt: options.clock.now(),
    })
    .onConflictDoNothing()
    .returning({ key: idempotencyKey.key });
  const where = and(eq(idempotencyKey.scope, options.scope), eq(idempotencyKey.key, options.key));
  if (claimed.length === 0) {
    const [stored] = await tx.select().from(idempotencyKey).where(where);
    if (!stored) throw new Error('idempotency key vanished');
    if (!stored.requestHash.equals(requestHash)) {
      throw new HttpError(
        422,
        'IDEMPOTENCY_KEY_REUSED',
        'This Idempotency-Key was used for a different request',
      );
    }
    return { statusCode: stored.statusCode, body: stored.body as B };
  }
  const response = await handler();
  await tx
    .update(idempotencyKey)
    .set({ statusCode: response.statusCode, body: response.body })
    .where(where);
  return response;
}
