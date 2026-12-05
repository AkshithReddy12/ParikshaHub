import type { Channel } from 'amqplib';

/** The four exchanges (events.md §2). */
export const EXCHANGES = {
  /** Topic; routing key `{producer}.{EventType}.v{major}`. */
  events: 'ph.events',
  /** Direct; routing key = work queue name. */
  jobs: 'ph.jobs',
  /** Direct; routing key `{queue}.retry.{n}` → a TTL queue that dead-letters back to `{queue}`. */
  retry: 'ph.retry',
  /** Direct; routing key `{queue}` → `{queue}.dlq`. */
  dlx: 'ph.dlx',
} as const;

export interface QueueSpec {
  /** e.g. `payment.events` or `cards.bulk`. */
  readonly name: string;
  /** The retry ladder: delay before attempt 2, 3, …; after the last rung the message goes to the DLQ. */
  readonly retryDelaysMs: readonly number[];
}

export interface QueueBinding {
  readonly exchange: string;
  readonly routingKeys: readonly string[];
}

export const retryQueueName = (queue: string, attempt: number): string =>
  `${queue}.retry.${attempt}`;
export const deadLetterQueueName = (queue: string): string => `${queue}.dlq`;

export async function declareExchanges(channel: Channel): Promise<void> {
  await channel.assertExchange(EXCHANGES.events, 'topic', { durable: true });
  await channel.assertExchange(EXCHANGES.jobs, 'direct', { durable: true });
  await channel.assertExchange(EXCHANGES.retry, 'direct', { durable: true });
  await channel.assertExchange(EXCHANGES.dlx, 'direct', { durable: true });
}

/**
 * Declares a work or event queue with its retry rungs and dead-letter queue, all idempotently.
 *
 * - The queue is quorum, with a delivery limit and at-least-once dead-lettering into `ph.dlx` (a poison message that
 *   keeps crashing the consumer ends in the DLQ instead of looping), and rejects publishes when full so the outbox
 *   keeps the row instead of the broker dropping it.
 * - Each retry rung is a durable queue with a fixed TTL that dead-letters straight back to the queue.
 * - The DLQ is a durable classic queue: no delivery limit, so inspecting it never loses a message.
 */
export async function declareQueue(
  channel: Channel,
  spec: QueueSpec,
  bindings: readonly QueueBinding[] = [],
): Promise<void> {
  await declareExchanges(channel);
  await channel.assertQueue(spec.name, {
    durable: true,
    arguments: {
      'x-queue-type': 'quorum',
      'x-delivery-limit': 10,
      'x-dead-letter-exchange': EXCHANGES.dlx,
      'x-dead-letter-routing-key': spec.name,
      'x-dead-letter-strategy': 'at-least-once',
      'x-overflow': 'reject-publish',
    },
  });
  for (const binding of bindings) {
    for (const key of binding.routingKeys)
      await channel.bindQueue(spec.name, binding.exchange, key);
  }

  const dlq = deadLetterQueueName(spec.name);
  await channel.assertQueue(dlq, { durable: true, arguments: { 'x-queue-type': 'classic' } });
  await channel.bindQueue(dlq, EXCHANGES.dlx, spec.name);

  for (const [index, delayMs] of spec.retryDelaysMs.entries()) {
    const rung = retryQueueName(spec.name, index + 1);
    await channel.assertQueue(rung, {
      durable: true,
      arguments: {
        'x-queue-type': 'classic',
        'x-message-ttl': delayMs,
        'x-dead-letter-exchange': '',
        'x-dead-letter-routing-key': spec.name,
      },
    });
    await channel.bindQueue(rung, EXCHANGES.retry, rung);
  }
}
