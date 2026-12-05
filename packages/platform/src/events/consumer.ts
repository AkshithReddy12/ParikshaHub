import { and, eq, sql } from 'drizzle-orm';
import type { ConfirmChannel, ConsumeMessage } from 'amqplib';
import type { Logger } from 'pino';
import type { Clock } from '../clock.js';
import type { Database } from '../db.js';
import { safeErrorMessage } from '../logger.js';
import { childSpan, newTrace, parseTraceparent, runWithTrace } from '../trace.js';
import { waitForConfirmsWithin } from './broker.js';
import { envelopeSchema, runWithEnvelope, type Envelope } from './envelope.js';
import type { Tx } from './outbox.js';
import { inbox, projectionCursor } from './tables.js';
import { EXCHANGES, retryQueueName, type QueueSpec } from './topology.js';

/** Throw from a handler for input that will never succeed (validation, corrupt data): straight to the DLQ. */
export class NonRetryableError extends Error {
  override readonly name: string = 'NonRetryableError';
}

export interface HandlerContext {
  /** The transaction the inbox row and cursor are written in; write the effect and any new outbox rows here. */
  readonly tx: Tx;
  /** 1 on first delivery, then 2, 3, … through the retry ladder. */
  readonly attempt: number;
  /**
   * With `ordering: 'aggregate'`: true when an earlier version of this aggregate has not been applied yet. Apply
   * anyway if the event is a full-state snapshot; otherwise throw to retry while the gap fills (events.md §4.3).
   */
  readonly gap: boolean;
}

export type Handler = (envelope: Envelope, context: HandlerContext) => Promise<void>;

export type Outcome = 'applied' | 'duplicate' | 'stale' | 'retried' | 'dead-lettered';

export interface ConsumeOptions {
  /** A confirm channel of its own (not shared with the relay), so retries are confirmed before the ack. */
  readonly channel: ConfirmChannel;
  readonly queue: QueueSpec;
  readonly database: Database<Record<string, unknown>>;
  readonly clock: Clock;
  readonly handler: Handler;
  /** Inbox key; defaults to the queue name. */
  readonly consumer?: string;
  readonly prefetch?: number;
  /**
   * Track `aggregate.version` per aggregate (events.md §4.3):
   * - `aggregate`: drop stale versions and flag gaps. Only correct when the queue is bound to every event type of
   *   that aggregate; otherwise versions of unbound types look like permanent gaps.
   * - `latest`: drop stale versions, never flag gaps. For consumers bound to some of an aggregate's events, each of
   *   which carries the full state they need.
   */
  readonly ordering?: 'none' | 'aggregate' | 'latest';
  /** Bound on broker confirms for retry and DLQ re-routing. Default 10 s. */
  readonly confirmTimeoutMs?: number;
  readonly logger?: Logger;
  /** Called after each message is settled; tests and metrics use it. */
  readonly onSettled?: (outcome: Outcome, envelope: Envelope | undefined) => void;
}

export interface Consumer {
  /** Stops taking new messages and waits up to `timeoutMs` for in-flight ones (events.md §4.7). */
  stop(timeoutMs?: number): Promise<void>;
}

const header = (msg: ConsumeMessage, name: string): unknown => msg.properties.headers?.[name];

/**
 * Consumes a queue with the platform's guarantees (ADR-005, events.md §4):
 * inbox dedup on `eventId` in the same transaction as the effect, optional aggregate-version ordering, the trace
 * restored for logs and new events, ack only after commit, failures to the retry ladder and then the DLQ.
 */
export async function consume(options: ConsumeOptions): Promise<Consumer> {
  const { channel, queue, database, clock, handler, logger } = options;
  const consumerName = options.consumer ?? queue.name;
  const inFlight = new Set<Promise<void>>();

  async function republish(
    msg: ConsumeMessage,
    exchange: string,
    routingKey: string,
    extra: Record<string, unknown>,
  ): Promise<void> {
    const headers = { ...(msg.properties.headers as Record<string, unknown>), ...extra };
    channel.publish(exchange, routingKey, msg.content, { ...msg.properties, headers });
    await waitForConfirmsWithin(channel, options.confirmTimeoutMs ?? 10_000);
  }

  async function deadLetter(msg: ConsumeMessage, attempt: number, reason: string): Promise<void> {
    await republish(msg, EXCHANGES.dlx, queue.name, {
      'x-attempt': attempt,
      'x-error': reason,
      'x-failed-at': clock.now().toISOString(),
    });
  }

  function parse(msg: ConsumeMessage): Envelope | Error {
    try {
      return envelopeSchema.parse(JSON.parse(msg.content.toString('utf8')));
    } catch (err) {
      return err instanceof Error ? err : new Error('unparseable message');
    }
  }

  async function processOne(
    msg: ConsumeMessage,
    parsed: Envelope | Error,
  ): Promise<[Outcome, Envelope | undefined]> {
    const attempt = Number(header(msg, 'x-attempt') ?? 0) + 1;
    if (parsed instanceof Error) {
      logger?.error({ err: parsed, queue: queue.name }, 'unreadable message sent to the DLQ');
      await deadLetter(msg, attempt, `Invalid envelope: ${safeErrorMessage(parsed)}`);
      return ['dead-lettered', undefined];
    }
    const envelope = parsed;

    try {
      const outcome = await database.db.transaction(async (tx): Promise<Outcome> => {
        const fresh = await tx
          .insert(inbox)
          .values({ consumer: consumerName, eventId: envelope.eventId, processedAt: clock.now() })
          .onConflictDoNothing()
          .returning({ eventId: inbox.eventId });
        if (fresh.length === 0) return 'duplicate';

        let gap = false;
        const { aggregate } = envelope;
        const ordered = options.ordering === 'aggregate' || options.ordering === 'latest';
        if (ordered) {
          // Make sure the cursor row exists before locking it: FOR UPDATE on a missing row locks nothing, so two
          // versions of a new aggregate could otherwise apply concurrently and out of order. A concurrent insert of
          // the same key waits here until the other transaction commits.
          await tx
            .insert(projectionCursor)
            .values({ aggregateType: aggregate.type, aggregateId: aggregate.id, appliedVersion: 0 })
            .onConflictDoNothing();
          const [cursor] = await tx
            .select({ applied: projectionCursor.appliedVersion })
            .from(projectionCursor)
            .where(
              and(
                eq(projectionCursor.aggregateType, aggregate.type),
                eq(projectionCursor.aggregateId, aggregate.id),
              ),
            )
            .for('update');
          const applied = cursor?.applied ?? 0;
          if (aggregate.version <= applied) return 'stale';
          gap = options.ordering === 'aggregate' && aggregate.version > applied + 1;
        }

        await runWithEnvelope(envelope, () => handler(envelope, { tx, attempt, gap }));

        if (ordered) {
          await tx
            .insert(projectionCursor)
            .values({
              aggregateType: aggregate.type,
              aggregateId: aggregate.id,
              appliedVersion: aggregate.version,
            })
            .onConflictDoUpdate({
              target: [projectionCursor.aggregateType, projectionCursor.aggregateId],
              set: {
                appliedVersion: sql`GREATEST(${projectionCursor.appliedVersion}, ${aggregate.version})`,
              },
            });
        }
        return 'applied';
      });
      if (outcome !== 'applied') logger?.debug({ eventId: envelope.eventId, outcome }, 'skipped');
      return [outcome, envelope];
    } catch (err) {
      const reason = safeErrorMessage(err);
      const retryable = !(err instanceof NonRetryableError);
      if (retryable && attempt <= queue.retryDelaysMs.length) {
        logger?.warn({ err, eventId: envelope.eventId, attempt }, 'handler failed; retrying');
        await republish(msg, EXCHANGES.retry, retryQueueName(queue.name, attempt), {
          'x-attempt': attempt,
          'x-error': reason,
        });
        return ['retried', envelope];
      }
      logger?.error({ err, eventId: envelope.eventId, attempt }, 'handler failed; sent to the DLQ');
      await deadLetter(msg, attempt, reason);
      return ['dead-lettered', envelope];
    }
  }

  function onMessage(msg: ConsumeMessage | null): void {
    if (!msg) return; // the broker cancelled the consumer (queue deleted)
    const parsed = parse(msg);
    // Continue the producer's trace: from the traceparent header, else from the envelope, else a new one.
    const incoming =
      parseTraceparent(header(msg, 'traceparent') as string | undefined) ??
      (parsed instanceof Error
        ? undefined
        : { traceId: parsed.traceId, spanId: '0'.repeat(16), flags: 1 });
    const trace = incoming ? childSpan(incoming) : newTrace();
    const work = runWithTrace(trace, async () => {
      try {
        const [outcome, envelope] = await processOne(msg, parsed);
        channel.ack(msg); // only after the transaction committed or the message was re-routed
        options.onSettled?.(outcome, envelope);
      } catch (err) {
        // Could not even re-route (broker trouble): put it back; the delivery limit stops endless loops.
        logger?.error({ err }, 'could not settle message; requeueing');
        try {
          channel.nack(msg, false, true);
        } catch (closed) {
          // The channel is gone (connection lost or closed): the broker requeues every unacked message itself.
          logger?.warn({ err: closed }, 'channel closed; the broker requeues the message');
        }
      }
    });
    inFlight.add(work);
    void work.finally(() => inFlight.delete(work));
  }

  await channel.prefetch(options.prefetch ?? 10);
  const { consumerTag } = await channel.consume(queue.name, onMessage, { noAck: false });

  return {
    async stop(timeoutMs = 25_000) {
      await channel.cancel(consumerTag);
      await Promise.race([
        Promise.allSettled([...inFlight]),
        new Promise((resolve) => setTimeout(resolve, timeoutMs).unref()),
      ]);
    },
  };
}
