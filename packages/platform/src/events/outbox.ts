import { and, asc, inArray, isNull, sql } from 'drizzle-orm';
import type { NodePgQueryResultHKT } from 'drizzle-orm/node-postgres';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import type { ConfirmChannel } from 'amqplib';
import type { Logger } from 'pino';
import type { Clock } from '../clock.js';
import type { Database } from '../db.js';
import { childSpan, formatTraceparent } from '../trace.js';
import { createEnvelope, eventRoutingKey, type Envelope, type NewEvent } from './envelope.js';
import { outbox } from './tables.js';
import { waitForConfirmsWithin } from './broker.js';
import { EXCHANGES } from './topology.js';

/** A Drizzle database or transaction for any service schema. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- callers pass their own schema type
export type Tx = PgDatabase<NodePgQueryResultHKT, any>;

export interface OutboxOptions {
  /** This service's name; the first part of every routing key. */
  readonly producer: string;
  readonly clock: Clock;
}

/**
 * Records events and jobs to publish. Call it inside the transaction that changes state, so the change and the
 * message commit together or not at all (ADR-005); the relay publishes them afterwards.
 */
export class Outbox {
  constructor(private readonly options: OutboxOptions) {}

  /** Adds an event for `ph.events`. */
  add<P>(tx: Tx, event: NewEvent<P>): Promise<Envelope<P>> {
    return this.#insert(tx, event, null);
  }

  /** Adds a job for the work queue `queue` on `ph.jobs`. */
  addJob<P>(tx: Tx, queue: string, job: NewEvent<P>): Promise<Envelope<P>> {
    return this.#insert(tx, job, queue);
  }

  /**
   * Adds many events for `ph.events` with multi-row inserts (for bulk fan-out such as one `AllocationChanged` per
   * candidate). Same guarantees as `add`: they commit with `tx` or not at all, and publish in the order given.
   */
  addMany<P>(tx: Tx, events: readonly NewEvent<P>[]): Promise<number> {
    return this.#insertMany(tx, events, null);
  }

  /** Adds many jobs for the work queue `queue` (bulk fan-out such as one card job per candidate), like `addMany`. */
  addJobs<P>(tx: Tx, queue: string, jobs: readonly NewEvent<P>[]): Promise<number> {
    return this.#insertMany(tx, jobs, queue);
  }

  async #insertMany<P>(
    tx: Tx,
    events: readonly NewEvent<P>[],
    jobQueue: string | null,
  ): Promise<number> {
    for (let i = 0; i < events.length; i += ADD_MANY_ROWS) {
      const rows = events
        .slice(i, i + ADD_MANY_ROWS)
        .map((event) =>
          toRow(createEnvelope(event, this.options.producer, this.options.clock), jobQueue),
        );
      await tx.insert(outbox).values(rows);
    }
    return events.length;
  }

  async #insert<P>(tx: Tx, event: NewEvent<P>, jobQueue: string | null): Promise<Envelope<P>> {
    const envelope = createEnvelope(event, this.options.producer, this.options.clock);
    await tx.insert(outbox).values(toRow(envelope, jobQueue));
    return envelope;
  }
}

/** Rows per insert in `addMany`: 12 columns each, well under Postgres's 65,535 parameters. */
const ADD_MANY_ROWS = 1_000;

function toRow(envelope: Envelope, jobQueue: string | null): typeof outbox.$inferInsert {
  return {
    eventId: envelope.eventId,
    eventType: envelope.type,
    schemaVersion: envelope.schemaVersion,
    aggregateType: envelope.aggregate.type,
    aggregateId: envelope.aggregate.id,
    aggregateVersion: envelope.aggregate.version,
    payload: envelope.payload,
    traceId: envelope.traceId,
    causationId: envelope.causationId ?? null,
    jobQueue,
    occurredAt: new Date(envelope.occurredAt),
  };
}

type OutboxRow = typeof outbox.$inferSelect;

function toEnvelope(row: OutboxRow, producer: string): Envelope {
  return {
    eventId: row.eventId,
    type: row.eventType,
    schemaVersion: row.schemaVersion,
    occurredAt: row.occurredAt.toISOString(),
    producer,
    traceId: row.traceId,
    causationId: row.causationId,
    aggregate: { type: row.aggregateType, id: row.aggregateId, version: row.aggregateVersion },
    payload: row.payload,
  };
}

export interface RelayOptions {
  readonly database: Database<Record<string, unknown>>;
  readonly channel: ConfirmChannel;
  readonly producer: string;
  readonly clock: Clock;
  readonly logger?: Logger;
  readonly batchSize?: number;
  /** Pause between polls when the outbox is empty. Default 200 ms. */
  readonly idleMs?: number;
  /** Give up on a batch (and roll back, releasing its locks) if the broker has not confirmed by then. Default 10 s. */
  readonly confirmTimeoutMs?: number;
}

/** Thrown when a job was published to a queue that does not exist; the batch rolls back and stays pending. */
export class UnroutableJobError extends Error {
  override readonly name = 'UnroutableJobError';
}

/**
 * Publishes outbox rows in `seq` order with publisher confirms, then marks them published.
 *
 * One relay per service publishes at a time (a transaction-scoped advisory lock), so order holds with any number of
 * replicas. A crash after publishing but before marking re-publishes the same `eventId` on restart; consumers dedup
 * on it. A crash before publishing leaves the row for the next run. Nothing committed is ever lost.
 */
export class OutboxRelay {
  readonly #options: RelayOptions;
  #running = false;
  #loop: Promise<void> | undefined;
  #wake: (() => void) | undefined;

  constructor(options: RelayOptions) {
    this.#options = options;
  }

  /** Publishes one batch. Returns how many rows were published (0 if empty or another replica holds the lock). */
  async publishBatch(): Promise<number> {
    const { database, channel, producer, clock } = this.#options;
    const lockKey = `ph:relay:${database.schema}`;
    return database.db.transaction(async (tx) => {
      const locked = await tx.execute<{ locked: boolean }>(
        sql`SELECT pg_try_advisory_xact_lock(hashtext(${lockKey})) AS locked`,
      );
      if (!locked.rows[0]?.locked) return 0;
      const rows = await tx
        .select()
        .from(outbox)
        .where(isNull(outbox.publishedAt))
        .orderBy(asc(outbox.seq))
        .limit(this.#options.batchSize ?? 100)
        .for('update');
      if (rows.length === 0) return 0;
      // A job must land in its queue: published as mandatory, the broker returns it if no queue is bound. Producers
      // declare every queue they send to at start-up (declareQueue), so a return means a missing declaration.
      const returned: string[] = [];
      const onReturn = (msg: { properties: { messageId?: unknown } }): void => {
        returned.push(String(msg.properties.messageId));
      };
      channel.on('return', onReturn);
      try {
        for (const row of rows) {
          const envelope = toEnvelope(row, producer);
          const exchange = row.jobQueue ? EXCHANGES.jobs : EXCHANGES.events;
          const routingKey = row.jobQueue ?? eventRoutingKey(envelope);
          // A new span in the trace that caused the event.
          const trace = childSpan({ traceId: row.traceId, spanId: '0'.repeat(16), flags: 1 });
          channel.publish(exchange, routingKey, Buffer.from(JSON.stringify(envelope)), {
            messageId: envelope.eventId,
            type: envelope.type,
            contentType: 'application/json',
            persistent: true,
            mandatory: row.jobQueue !== null,
            timestamp: Math.floor(clock.nowMs() / 1000),
            headers: {
              traceparent: formatTraceparent(trace),
              'x-schema-version': envelope.schemaVersion,
            },
          });
        }
        // Rejects if the broker nacks any message (e.g. a full queue) or does not answer in time; the transaction rolls
        // back, so the rows stay pending and their locks are released.
        await waitForConfirmsWithin(channel, this.#options.confirmTimeoutMs ?? 10_000);
      } finally {
        channel.off('return', onReturn);
      }
      // A return is delivered before the confirm of the same message, so `returned` is complete here.
      if (returned.length > 0) {
        throw new UnroutableJobError(`no queue bound for job(s) ${returned.join(', ')}`);
      }
      await tx
        .update(outbox)
        .set({ publishedAt: clock.now() })
        .where(
          and(
            inArray(
              outbox.seq,
              rows.map((r) => r.seq),
            ),
            isNull(outbox.publishedAt),
          ),
        );
      this.#options.logger?.debug({ count: rows.length }, 'outbox batch published');
      return rows.length;
    });
  }

  /** Publishes continuously until `stop()`. Errors are logged and retried after a pause. */
  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#loop = (async () => {
      while (this.#running) {
        let published = 0;
        try {
          published = await this.publishBatch();
        } catch (err) {
          this.#options.logger?.warn({ err }, 'outbox relay batch failed; will retry');
        }
        if (published === 0 && this.#running) await this.#pause(this.#options.idleMs ?? 200);
      }
    })();
  }

  /** Skips the idle pause, e.g. right after a request committed outbox rows. */
  wake(): void {
    this.#wake?.();
  }

  async stop(): Promise<void> {
    this.#running = false;
    this.#wake?.();
    await this.#loop;
  }

  #pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done(): void {
        clearTimeout(timer);
        resolve();
      }
      this.#wake = done;
    });
  }
}
