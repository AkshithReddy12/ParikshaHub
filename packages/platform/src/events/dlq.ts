import type { ConfirmChannel, GetMessage } from 'amqplib';
import { deadLetterQueueName } from './topology.js';

export interface DeadLetter {
  readonly messageId: string | undefined;
  readonly type: string | undefined;
  readonly attempt: number | undefined;
  readonly error: string | undefined;
  readonly failedAt: string | undefined;
}

const headersOf = (msg: GetMessage): Record<string, unknown> => msg.properties.headers ?? {};

function describe(msg: GetMessage): DeadLetter {
  const h = headersOf(msg);
  return {
    messageId: msg.properties.messageId as string | undefined,
    type: msg.properties.type as string | undefined,
    attempt: typeof h['x-attempt'] === 'number' ? h['x-attempt'] : undefined,
    error: typeof h['x-error'] === 'string' ? h['x-error'] : undefined,
    failedAt: typeof h['x-failed-at'] === 'string' ? h['x-failed-at'] : undefined,
  };
}

/** Takes every message currently in the DLQ without acking, runs `fn`, then returns the rest in order. */
async function withAllMessages<T>(
  channel: ConfirmChannel,
  dlq: string,
  fn: (messages: GetMessage[]) => Promise<{ result: T; consumed: Set<GetMessage> }>,
): Promise<T> {
  const { messageCount } = await channel.checkQueue(dlq);
  const messages: GetMessage[] = [];
  for (let i = 0; i < messageCount; i += 1) {
    const msg = await channel.get(dlq, { noAck: false });
    if (!msg) break;
    messages.push(msg);
  }
  let consumed = new Set<GetMessage>();
  try {
    const outcome = await fn(messages);
    consumed = outcome.consumed;
    return outcome.result;
  } finally {
    for (const msg of messages) {
      if (consumed.has(msg)) channel.ack(msg);
      else channel.nack(msg, false, true);
    }
  }
}

/** Lists what is in `{queue}.dlq` without removing anything. */
export function listDeadLetters(channel: ConfirmChannel, queue: string): Promise<DeadLetter[]> {
  return withAllMessages(channel, deadLetterQueueName(queue), (messages) =>
    Promise.resolve({ result: messages.map(describe), consumed: new Set() }),
  );
}

/**
 * Sends dead letters back to `queue` for another try, all of them or only `messageId`. The retry count starts
 * again. A message leaves the DLQ only after the broker confirmed the copy on the queue.
 */
export function replayDeadLetters(
  channel: ConfirmChannel,
  queue: string,
  filter: { messageId?: string } = {},
): Promise<DeadLetter[]> {
  return withAllMessages(channel, deadLetterQueueName(queue), async (messages) => {
    const chosen = messages.filter(
      (m) => filter.messageId === undefined || m.properties.messageId === filter.messageId,
    );
    for (const msg of chosen) {
      const {
        'x-attempt': _attempt,
        'x-error': _error,
        'x-failed-at': _failedAt,
        ...headers
      } = headersOf(msg);
      channel.sendToQueue(queue, msg.content, { ...msg.properties, headers });
    }
    await channel.waitForConfirms();
    return { result: chosen.map(describe), consumed: new Set(chosen) };
  });
}
