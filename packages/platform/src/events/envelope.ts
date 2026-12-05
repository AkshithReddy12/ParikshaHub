import { AsyncLocalStorage } from 'node:async_hooks';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import type { Clock } from '../clock.js';
import { currentTrace, newTrace } from '../trace.js';

/** The envelope every event and job carries (events.md §1). Unknown fields are ignored, not rejected. */
export const envelopeSchema = z.looseObject({
  eventId: z.uuid(),
  type: z.string().regex(/^[A-Za-z][A-Za-z0-9]*$/, 'must be an alphanumeric type name'),
  schemaVersion: z.string().regex(/^\d+\.\d+$/, 'must be major.minor'),
  occurredAt: z.iso.datetime({ offset: true }),
  producer: z.string().min(1),
  traceId: z.string().regex(/^[0-9a-f]{32}$/),
  causationId: z.uuid().nullable().optional(),
  aggregate: z.object({
    type: z.string().min(1),
    id: z.string().min(1),
    version: z.number().int().nonnegative(),
  }),
  payload: z.unknown(),
});

export interface Envelope<P = unknown> {
  readonly eventId: string;
  readonly type: string;
  readonly schemaVersion: string;
  readonly occurredAt: string;
  readonly producer: string;
  readonly traceId: string;
  readonly causationId?: string | null | undefined;
  readonly aggregate: { readonly type: string; readonly id: string; readonly version: number };
  readonly payload: P;
}

/** What a producer supplies; the platform fills in id, time, producer and trace. */
export interface NewEvent<P = unknown> {
  readonly type: string;
  readonly schemaVersion: string;
  readonly aggregate: { readonly type: string; readonly id: string; readonly version: number };
  readonly payload: P;
  readonly causationId?: string | null;
}

export function majorVersion(schemaVersion: string): number {
  return Number.parseInt(schemaVersion.split('.')[0] ?? '', 10);
}

/** Routing key on `ph.events`: `{producer}.{EventType}.v{major}`, e.g. `payment.FeePaid.v1`. */
export function eventRoutingKey(
  envelope: Pick<Envelope, 'producer' | 'type' | 'schemaVersion'>,
): string {
  return `${envelope.producer}.${envelope.type}.v${majorVersion(envelope.schemaVersion)}`;
}

const handling = new AsyncLocalStorage<Envelope>();

/** Runs `fn` while handling `envelope`; events created inside default their `causationId` to its `eventId`. */
export function runWithEnvelope<T>(envelope: Envelope, fn: () => T): T {
  return handling.run(envelope, fn);
}

/** The event or job the current code is handling, if any. */
export function currentEnvelope(): Envelope | undefined {
  return handling.getStore();
}

/**
 * Builds the full envelope: UUIDv7 id and `occurredAt` from the platform clock; trace and causation from the event
 * being handled, if any.
 */
export function createEnvelope<P>(event: NewEvent<P>, producer: string, clock: Clock): Envelope<P> {
  const nowMs = clock.nowMs();
  const cause = currentEnvelope();
  return envelopeSchema.parse({
    eventId: uuidv7({ msecs: nowMs }),
    type: event.type,
    schemaVersion: event.schemaVersion,
    occurredAt: new Date(nowMs).toISOString(),
    producer,
    traceId: (currentTrace() ?? (cause ? { traceId: cause.traceId } : newTrace())).traceId,
    causationId: event.causationId ?? cause?.eventId ?? null,
    aggregate: event.aggregate,
    payload: event.payload,
  }) as Envelope<P>;
}
