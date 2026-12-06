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
import { EXCHANGES, brokerCheck, connectBroker, consume, declareQueue } from '@ph/platform/events';
import { Redis } from 'ioredis';
import { z } from 'zod';
import { buildPublicRead } from './app.js';
import { RedisQrCache } from './cache.js';
import { PROJECTED_EVENTS, dropAfterCommit, project } from './projections.js';
import { tables } from './schema.js';

export const publicReadEnvSchema = baseEnvSchema.and(
  z.object({
    AMQP_URL: z.url({ protocol: /^amqps?$/ }),
    PUBLIC_READ_QUEUE: z.string().default('public-read.events'),
    /** Seconds a QR answer is cached in Redis. */
    QR_CACHE_TTL_SECONDS: z.coerce.number().int().min(1).max(30).default(10),
  }),
);

/** Projection events: 5 s, 30 s, 5 min, then `public-read.events.dlq`. */
const EVENT_RETRY_MS = [5_000, 30_000, 300_000];

/** public-read: the public QR check, fed by admit-card events. It calls no other service. */
export async function start(env: NodeJS.ProcessEnv = process.env): Promise<Component> {
  const config = loadConfig(publicReadEnvSchema, env);
  const logger = createLogger({ service: 'public-read', level: config.LOG_LEVEL });
  const database = createDatabase({
    ...loadServiceDbEnv('public-read', env),
    tables,
    applicationName: 'public-read',
    logger,
  });
  await runPlatformMigrations(database);
  await runMigrations(database, fileURLToPath(new URL('../drizzle', import.meta.url)));
  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 2 });
  const subscriber = new Redis(config.REDIS_URL);
  // Its own client with a short timeout: a slow cache must not slow a check (the database answers instead).
  const cacheRedis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 0, commandTimeout: 250 });
  const cache = new RedisQrCache(cacheRedis, logger);
  const clock = await RedisClock.start({
    redis,
    subscriber,
    allowOverride: config.TEST_CONTROL_ENABLED,
    logger,
  });
  const broker = await connectBroker({
    url: config.AMQP_URL,
    name: 'public-read-consumer',
    logger,
  });
  const drops = dropAfterCommit(cache);
  const queue = { name: config.PUBLIC_READ_QUEUE, retryDelaysMs: EVENT_RETRY_MS };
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
    handler: project({ clock, cache, onChanged: drops.record }),
    onSettled: drops.onSettled,
  });

  const health = new HealthRegistry(logger)
    .register('db', postgresCheck(database.pool))
    .register('redis', redisCheck(redis))
    .register('broker', brokerCheck(broker.channel));
  const app = buildPublicRead({
    db: database.db,
    logger,
    cache,
    cacheTtlSeconds: config.QR_CACHE_TTL_SECONDS,
    health,
  });
  const server = await listen(app, config.PORT);
  logger.info({ port: config.PORT }, 'listening');
  return {
    name: 'public-read',
    async stop() {
      await closeServer(server);
      await consumer.stop();
      await broker.close();
      await clock.stop();
      subscriber.disconnect();
      cacheRedis.disconnect();
      await redis.quit();
      await database.close();
    },
  };
}
