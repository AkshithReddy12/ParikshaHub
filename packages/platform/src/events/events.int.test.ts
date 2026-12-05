import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { integer, pgTable, text } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ManualClock } from '../clock.js';
import { createDatabase, runPlatformMigrations, type Database } from '../db.js';
import { createTestDatabase, type TestDatabase } from '../testing.js';
import { currentTrace, newTrace, runWithTrace } from '../trace.js';
import { connectBroker, type Broker } from './broker.js';
import {
  NonRetryableError,
  consume,
  type Consumer,
  type Handler,
  type Outcome,
} from './consumer.js';
import { listDeadLetters, replayDeadLetters } from './dlq.js';
import { createEnvelope, type Envelope } from './envelope.js';
import { Outbox, OutboxRelay } from './outbox.js';
import { EXCHANGES, declareQueue, deadLetterQueueName, retryQueueName } from './topology.js';

const AMQP_URL = process.env.TEST_AMQP_URL ?? 'amqp://ph:ph_local_only@localhost:5672';

// A service-owned table the handlers change, to check effects happen exactly once and roll back with failures.
const seat = pgTable('seat', { id: text('id').primaryKey(), taken: integer('taken').notNull() });

describe('event backbone (needs the Postgres and RabbitMQ containers)', () => {
  const run = `t${randomBytes(3).toString('hex')}`;
  const producer = `${run}prod`;
  const queue = { name: `${run}.events`, retryDelaysMs: [50, 50, 50] };
  const clock = new ManualClock('2026-12-05T10:00:00Z');
  const outbox = new Outbox({ producer, clock });
  let testDb: TestDatabase;
  let database: Database<Record<string, unknown>>;
  const brokers: Broker[] = [];
  let consumer: Consumer | undefined;
  let settled: { outcome: Outcome; envelope: Envelope | undefined }[] = [];

  const broker = async (): Promise<Broker> => {
    const b = await connectBroker({ url: AMQP_URL, name: `${run}-test` });
    brokers.push(b);
    return b;
  };
  const relay = async (): Promise<OutboxRelay> =>
    new OutboxRelay({ database, channel: (await broker()).channel, producer, clock });

  async function startConsumer(
    handler: Handler,
    ordering: 'none' | 'aggregate' = 'none',
    prefetch = 10,
  ) {
    await consumer?.stop(1000);
    consumer = await consume({
      channel: (await broker()).channel,
      queue,
      database,
      clock,
      handler,
      ordering,
      prefetch,
      onSettled: (outcome, envelope) => settled.push({ outcome, envelope }),
    });
  }

  const takeSeat: Handler = async (envelope, { tx }) => {
    const { seatId } = envelope.payload as { seatId: string };
    await tx
      .insert(seat)
      .values({ id: seatId, taken: 1 })
      .onConflictDoUpdate({ target: seat.id, set: { taken: sql`${seat.taken} + 1` } });
  };

  const seatCount = async (id: string): Promise<number | undefined> =>
    (
      await database.db
        .select()
        .from(seat)
        .where(sql`${seat.id} = ${id}`)
    )[0]?.taken;

  /** The producer side: change state and record the event in one transaction. */
  const submit = (seatId: string, version = 1) =>
    database.db.transaction((tx) =>
      outbox.add(tx, {
        type: 'SeatRequested',
        schemaVersion: '1.0',
        aggregate: { type: 'Seat', id: seatId, version },
        payload: { seatId },
      }),
    );

  const outcomes = (eventId: string) =>
    settled.filter((s) => s.envelope?.eventId === eventId).map((s) => s.outcome);

  beforeAll(async () => {
    testDb = await createTestDatabase();
    database = createDatabase({ url: testDb.url, schema: 'svc' });
    await runPlatformMigrations(database);
    await database.pool.query(
      'CREATE TABLE svc.seat (id text PRIMARY KEY, taken integer NOT NULL)',
    );
    const setup = await broker();
    await declareQueue(setup.channel, queue, [
      { exchange: EXCHANGES.events, routingKeys: [`${producer}.#`] },
    ]);
  });

  beforeEach(() => {
    settled = [];
  });

  afterAll(async () => {
    await consumer?.stop(1000);
    const cleanup = brokers[0]?.channel;
    if (cleanup) {
      const names = [queue.name, deadLetterQueueName(queue.name)];
      queue.retryDelaysMs.forEach((_d, i) => names.push(retryQueueName(queue.name, i + 1)));
      for (const name of names) await cleanup.deleteQueue(name).catch(() => undefined);
    }
    for (const b of brokers) await b.close();
    await database?.close();
    await testDb?.drop();
  });

  it('delivers a committed event once, with the trace of the request that caused it', async () => {
    const seen: (string | undefined)[] = [];
    await startConsumer(async (envelope, ctx) => {
      seen.push(currentTrace()?.traceId);
      await takeSeat(envelope, ctx);
    });
    const trace = newTrace();
    const envelope = await runWithTrace(trace, () => submit('s-happy'));
    expect(await (await relay()).publishBatch()).toBe(1);
    await vi.waitFor(() => expect(outcomes(envelope.eventId)).toEqual(['applied']));
    expect(await seatCount('s-happy')).toBe(1);
    expect(seen).toEqual([trace.traceId]);
  });

  it('survives a crash between the database commit and the publish: the row is published on restart', async () => {
    await startConsumer(takeSeat);
    const envelope = await submit('s-crash-before-publish');
    // The relay's broker connection dies before it publishes: the batch fails and nothing is marked.
    const doomed = await relay();
    await brokers.at(-1)!.close();
    await expect(doomed.publishBatch()).rejects.toThrow();
    const pending = await database.pool.query(
      'SELECT count(*)::int AS n FROM svc.outbox WHERE published_at IS NULL',
    );
    expect(pending.rows[0]).toEqual({ n: 1 });
    // A restarted relay publishes it.
    expect(await (await relay()).publishBatch()).toBe(1);
    await vi.waitFor(() => expect(outcomes(envelope.eventId)).toEqual(['applied']));
    expect(await seatCount('s-crash-before-publish')).toBe(1);
  });

  it('survives a crash after publishing but before marking: the re-publish is deduplicated', async () => {
    await startConsumer(takeSeat);
    const envelope = await submit('s-crash-after-publish');
    const r = await relay();
    expect(await r.publishBatch()).toBe(1);
    // Simulate losing the "published" mark (crash before the relay's transaction committed).
    await database.pool.query('UPDATE svc.outbox SET published_at = NULL WHERE event_id = $1', [
      envelope.eventId,
    ]);
    expect(await r.publishBatch()).toBe(1);
    await vi.waitFor(() =>
      expect(outcomes(envelope.eventId).sort()).toEqual(['applied', 'duplicate']),
    );
    expect(await seatCount('s-crash-after-publish')).toBe(1);
  });

  it('applies a message delivered twice by the broker only once', async () => {
    await startConsumer(takeSeat);
    const { channel } = await broker();
    const envelope = createEnvelope(
      {
        type: 'SeatRequested',
        schemaVersion: '1.0',
        aggregate: { type: 'Seat', id: 's-dup', version: 1 },
        payload: { seatId: 's-dup' },
      },
      producer,
      clock,
    );
    for (let i = 0; i < 2; i += 1) {
      channel.sendToQueue(queue.name, Buffer.from(JSON.stringify(envelope)), {
        messageId: envelope.eventId,
        persistent: true,
      });
    }
    await channel.waitForConfirms();
    await vi.waitFor(() =>
      expect(outcomes(envelope.eventId).sort()).toEqual(['applied', 'duplicate']),
    );
    expect(await seatCount('s-dup')).toBe(1);
  });

  it('rolls back a failed attempt, retries it, and applies it once', async () => {
    const attempts: number[] = [];
    await startConsumer(async (envelope, ctx) => {
      attempts.push(ctx.attempt);
      await takeSeat(envelope, ctx); // written, then rolled back on the throw below
      if (ctx.attempt < 3) throw new Error('downstream not ready');
    });
    const envelope = await submit('s-retry');
    await (await relay()).publishBatch();
    await vi.waitFor(() =>
      expect(outcomes(envelope.eventId)).toEqual(['retried', 'retried', 'applied']),
    );
    expect(attempts).toEqual([1, 2, 3]);
    expect(await seatCount('s-retry')).toBe(1);
  });

  it('dead-letters after the last retry, with a PII-free reason, and replays on request', async () => {
    let healthy = false;
    await startConsumer(async (envelope, ctx) => {
      if (!healthy) throw new Error('insert failed\nparams: 9876543210');
      await takeSeat(envelope, ctx);
    });
    const envelope = await submit('s-dlq');
    await (await relay()).publishBatch();
    await vi.waitFor(() => expect(outcomes(envelope.eventId).at(-1)).toBe('dead-lettered'));
    expect(outcomes(envelope.eventId)).toEqual(['retried', 'retried', 'retried', 'dead-lettered']);

    const { channel } = await broker();
    const letters = await listDeadLetters(channel, queue.name);
    expect(letters).toEqual([
      expect.objectContaining({ messageId: envelope.eventId, type: 'SeatRequested', attempt: 4 }),
    ]);
    expect(letters[0]?.error).toContain('insert failed');
    expect(letters[0]?.error).not.toContain('9876543210');
    // Listing leaves it in place.
    expect(await listDeadLetters(channel, queue.name)).toHaveLength(1);

    healthy = true;
    const replayed = await replayDeadLetters(channel, queue.name, { messageId: envelope.eventId });
    expect(replayed).toHaveLength(1);
    await vi.waitFor(() => expect(outcomes(envelope.eventId).at(-1)).toBe('applied'));
    expect(await seatCount('s-dlq')).toBe(1);
    expect(await listDeadLetters(channel, queue.name)).toEqual([]);
  });

  it('replays only the chosen dead letter and keeps the rest', async () => {
    await startConsumer(() => Promise.reject(new NonRetryableError('bad input')));
    const first = await submit('s-keep-1');
    const second = await submit('s-keep-2');
    await (await relay()).publishBatch();
    await vi.waitFor(() => {
      expect(outcomes(first.eventId)).toEqual(['dead-lettered']); // no retries for non-retryable errors
      expect(outcomes(second.eventId)).toEqual(['dead-lettered']);
    });
    await startConsumer(takeSeat);
    const { channel } = await broker();
    await replayDeadLetters(channel, queue.name, { messageId: second.eventId });
    await vi.waitFor(() => expect(outcomes(second.eventId).at(-1)).toBe('applied'));
    const left = await listDeadLetters(channel, queue.name);
    expect(left.map((l) => l.messageId)).toEqual([first.eventId]);
    await replayDeadLetters(channel, queue.name);
    await vi.waitFor(() => expect(outcomes(first.eventId).at(-1)).toBe('applied'));
  });

  it('sends an unreadable message straight to the DLQ', async () => {
    await startConsumer(takeSeat);
    const { channel } = await broker();
    channel.sendToQueue(queue.name, Buffer.from('{"not":"an envelope"}'), {
      messageId: 'garbage-1',
    });
    await channel.waitForConfirms();
    await vi.waitFor(() => expect(settled.map((s) => s.outcome)).toContain('dead-lettered'));
    const letters = await listDeadLetters(channel, queue.name);
    expect(letters.find((l) => l.messageId === 'garbage-1')?.error).toMatch(/Invalid envelope/);
    await replayDeadLetters(channel, queue.name, { messageId: 'garbage-1' }).then(() =>
      vi.waitFor(() =>
        expect(settled.filter((s) => s.outcome === 'dead-lettered')).toHaveLength(2),
      ),
    );
    // Clean up the poison message for the next tests.
    await startConsumer(takeSeat);
    const after = await listDeadLetters(channel, queue.name);
    expect(after.map((l) => l.messageId)).toEqual(['garbage-1']);
    while ((await channel.get(deadLetterQueueName(queue.name), { noAck: true })) !== false);
  });

  it('drops stale aggregate versions and flags gaps', async () => {
    const gaps: [number, boolean][] = [];
    await startConsumer(async (envelope, ctx) => {
      gaps.push([envelope.aggregate.version, ctx.gap]);
      await takeSeat(envelope, ctx);
    }, 'aggregate');
    const v1 = await submit('s-order', 1);
    const v3 = await submit('s-order', 3);
    const r = await relay();
    await r.publishBatch();
    await vi.waitFor(() => expect(settled).toHaveLength(2));
    const late = await submit('s-order', 2); // arrives after 3 was applied
    await r.publishBatch();
    await vi.waitFor(() => expect(outcomes(late.eventId)).toEqual(['stale']));
    expect(outcomes(v1.eventId)).toEqual(['applied']);
    expect(outcomes(v3.eventId)).toEqual(['applied']);
    expect(gaps).toEqual([
      [1, false],
      [3, true],
    ]);
  });

  it('publishes in outbox order, one relay at a time, each row once', async () => {
    const order: string[] = [];
    await startConsumer(
      async (envelope, ctx) => {
        order.push((envelope.payload as { seatId: string }).seatId);
        await takeSeat(envelope, ctx);
      },
      'none',
      1,
    ); // one at a time, so arrival order is visible
    const ids = Array.from({ length: 20 }, (_v, i) => `s-order-${String(i).padStart(2, '0')}`);
    for (const id of ids) await submit(id);
    const relays = await Promise.all([relay(), relay(), relay()]);
    const published = await Promise.all(relays.map((r) => r.publishBatch()));
    expect(published.sort((a, b) => b - a)).toEqual([20, 0, 0]);
    await vi.waitFor(() => expect(order).toHaveLength(20));
    expect(settled.every((s) => s.outcome === 'applied')).toBe(true);
    expect(order).toEqual(ids);
  });
});
