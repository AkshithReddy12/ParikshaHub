import { connect, type ChannelModel, type ConfirmChannel } from 'amqplib';
import type { Logger } from 'pino';
import type { HealthCheck } from '../health.js';
import { declareExchanges } from './topology.js';

export interface Broker {
  readonly connection: ChannelModel;
  /** A confirm channel: every publish is acknowledged by the broker before it counts as sent. */
  readonly channel: ConfirmChannel;
  close(): Promise<void>;
}

export interface BrokerOptions {
  readonly url: string;
  /** Shown in the RabbitMQ management UI, e.g. "payment". */
  readonly name: string;
  readonly logger?: Logger;
  /**
   * Called when the connection closes unexpectedly. Default: exit the process with code 1 so the container's
   * `restart: unless-stopped` policy starts a fresh one (Compose does not restart merely unhealthy containers).
   * Unacked messages return to their queues and unpublished outbox rows stay pending, so nothing is lost.
   */
  readonly onConnectionLost?: (err: Error | undefined) => void;
}

/** Thrown when the broker does not confirm publishes in time (blocked by a memory or disk alarm, or wedged). */
export class ConfirmTimeoutError extends Error {
  override readonly name = 'ConfirmTimeoutError';
}

/** `waitForConfirms` bounded by `timeoutMs`, so a stalled broker cannot hold a caller (and its locks) forever. */
export async function waitForConfirmsWithin(
  channel: Pick<ConfirmChannel, 'waitForConfirms'>,
  timeoutMs: number,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      channel.waitForConfirms(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new ConfirmTimeoutError(`broker did not confirm within ${timeoutMs} ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Connects to RabbitMQ, opens a confirm channel and declares the exchanges. If the connection drops, readiness
 * fails (see `brokerCheck`) and the container is restarted; unacked messages return to their queues.
 */
export async function connectBroker(options: BrokerOptions): Promise<Broker> {
  const connection = await connect(options.url, {
    clientProperties: { connection_name: options.name },
  });
  let closing = false;
  connection.on('error', (err: Error) => options.logger?.error({ err }, 'broker connection error'));
  connection.on('blocked', (reason: string) =>
    options.logger?.warn({ reason }, 'broker blocked publishing (resource alarm)'),
  );
  connection.on('unblocked', () => options.logger?.info('broker unblocked publishing'));
  connection.on('close', (err?: Error) => {
    if (closing) return;
    options.logger?.fatal({ err }, 'broker connection closed unexpectedly');
    (options.onConnectionLost ?? (() => process.exit(1)))(err);
  });
  const channel = await connection.createConfirmChannel();
  channel.on('error', (err: Error) => options.logger?.error({ err }, 'broker channel error'));
  await declareExchanges(channel);
  return {
    connection,
    channel,
    async close() {
      closing = true;
      await channel.close().catch(() => undefined);
      await connection.close().catch(() => undefined);
    },
  };
}

/** Readiness: the channel can still talk to the broker. */
export const brokerCheck =
  (channel: ConfirmChannel): HealthCheck =>
  () =>
    channel.checkExchange('ph.events');
