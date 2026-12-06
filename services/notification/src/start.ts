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
  refuseLocalDefaults,
  runMigrations,
  runPlatformMigrations,
  type Component,
} from '@ph/platform';
import { EXCHANGES, brokerCheck, connectBroker, consume, declareQueue } from '@ph/platform/events';
import { Redis } from 'ioredis';
import { z } from 'zod';
import { buildNotification } from './app.js';
import { PROJECTED_EVENTS, project } from './projections.js';
import { tables } from './schema.js';

export const notificationEnvSchema = refuseLocalDefaults(
  baseEnvSchema.and(
    z.object({
      AMQP_URL: z.url({ protocol: /^amqps?$/ }),
      INTERNAL_IDENTITY_SECRET: z.string().min(16),
      NOTIFICATION_QUEUE: z.string().default('notification.events'),
    }),
  ),
  ['INTERNAL_IDENTITY_SECRET'],
);

/** Events: 5 s, 30 s, 5 min, then `notification.events.dlq`. */
const EVENT_RETRY_MS = [5_000, 30_000, 300_000];

/** notification: creates candidate notifications from events, once each. It calls no other service. */
export async function start(env: NodeJS.ProcessEnv = process.env): Promise<Component> {
  const config = loadConfig(notificationEnvSchema, env);
  const logger = createLogger({ service: 'notification', level: config.LOG_LEVEL });
  const database = createDatabase({
    ...loadServiceDbEnv('notification', env),
    tables,
    applicationName: 'notification',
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
  const broker = await connectBroker({
    url: config.AMQP_URL,
    name: 'notification-consumer',
    logger,
  });
  const queue = { name: config.NOTIFICATION_QUEUE, retryDelaysMs: EVENT_RETRY_MS };
  await declareQueue(broker.channel, queue, [
    { exchange: EXCHANGES.events, routingKeys: PROJECTED_EVENTS },
  ]);
  const consumer = await consume({
    channel: broker.channel,
    queue,
    database,
    clock,
    logger,
    prefetch: 50,
    handler: project({ clock, logger }),
  });

  const health = new HealthRegistry(logger)
    .register('db', postgresCheck(database.pool))
    .register('redis', redisCheck(redis))
    .register('broker', brokerCheck(broker.channel));
  const app = buildNotification({
    db: database.db,
    logger,
    clock,
    identitySecret: config.INTERNAL_IDENTITY_SECRET,
    health,
  });
  const server = await listen(app, config.PORT);
  logger.info({ port: config.PORT }, 'listening');
  return {
    name: 'notification',
    async stop() {
      await closeServer(server);
      await consumer.stop();
      await broker.close();
      await clock.stop();
      subscriber.disconnect();
      await redis.quit();
      await database.close();
    },
  };
}
