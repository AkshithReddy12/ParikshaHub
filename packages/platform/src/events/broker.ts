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
  connection.on('close', () => {
    if (!closing) options.logger?.error('broker connection closed unexpectedly');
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
