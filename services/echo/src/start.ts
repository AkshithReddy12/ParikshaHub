import { fileURLToPath } from 'node:url';
import {
  HealthRegistry,
  RedisClock,
  baseEnvSchema,
  closeServer,
  createDatabase,
  createLogger,
  listen,
  loadConfig,
  loadServiceDbEnv,
  postgresCheck,
  redisCheck,
  runMigrations,
  runPlatformMigrations,
  type Component,
} from '@ph/platform';
import {
  EXCHANGES,
  Outbox,
  OutboxRelay,
  brokerCheck,
  connectBroker,
  consume,
  declareQueue,
} from '@ph/platform/events';
import { Redis } from 'ioredis';
import { z } from 'zod';
import { ECHO_RECORDED, buildEcho, markProcessed } from './app.js';
import { tables } from './schema.js';

const envSchema = baseEnvSchema.and(
  z.object({
    AMQP_URL: z.url({ protocol: /^amqps?$/ }),
    INTERNAL_IDENTITY_SECRET: z.string().min(16),
    /** Consumer queue; tests use their own so a running stack never takes their messages. */
    ECHO_QUEUE: z.string().min(1).default('echo.events'),
  }),
);

const RETRY_DELAYS_MS = [5_000, 30_000, 300_000];

export async function start(env: NodeJS.ProcessEnv = process.env): Promise<Component> {
  const config = loadConfig(envSchema, env);
  const logger = createLogger({ service: 'echo', level: config.LOG_LEVEL });
  const queue = { name: config.ECHO_QUEUE, retryDelaysMs: RETRY_DELAYS_MS };
  const database = createDatabase({
    ...loadServiceDbEnv('echo', env),
    tables,
    applicationName: 'echo',
    logger,
  });
  await runPlatformMigrations(database);
  await runMigrations(database, fileURLToPath(new URL('../drizzle', import.meta.url)));

  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 2 });
  const subscriber = new Redis(config.REDIS_URL);
  const clock = await RedisClock.start({
    redis,
    subscriber,
    allowOverride: config.TEST_CONTROL_ENABLED,
    logger,
  });

  // Separate connections for publishing and consuming, so a slow consumer never delays the relay's confirms.
  const publisher = await connectBroker({ url: config.AMQP_URL, name: 'echo-relay', logger });
  const subscriberBroker = await connectBroker({
    url: config.AMQP_URL,
    name: 'echo-consumer',
    logger,
  });
  await declareQueue(subscriberBroker.channel, queue, [
    { exchange: EXCHANGES.events, routingKeys: [`echo.${ECHO_RECORDED}.v1`] },
  ]);

  const relay = new OutboxRelay({
    database,
    channel: publisher.channel,
    producer: 'echo',
    clock,
    logger,
  });
  relay.start();
  const consumer = await consume({
    channel: subscriberBroker.channel,
    queue,
    database,
    clock,
    logger,
    handler: markProcessed(clock),
  });

  const health = new HealthRegistry(logger)
    .register('db', postgresCheck(database.pool))
    .register('redis', redisCheck(redis))
    .register('broker', brokerCheck(publisher.channel));
  const app = buildEcho({
    db: database.db,
    clock,
    logger,
    identitySecret: config.INTERNAL_IDENTITY_SECRET,
    outbox: new Outbox({ producer: 'echo', clock }),
    health,
    onCommitted: () => relay.wake(),
  });
  const server = await listen(app, config.PORT);
  logger.info({ port: config.PORT }, 'listening');

  return {
    name: 'echo',
    async stop() {
      await closeServer(server);
      await consumer.stop();
      await relay.stop();
      await subscriberBroker.close();
      await publisher.close();
      await clock.stop();
      subscriber.disconnect();
      await redis.quit();
      await database.close();
    },
  };
}
