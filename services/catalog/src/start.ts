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
import { Outbox, OutboxRelay, brokerCheck, connectBroker } from '@ph/platform/events';
import { Redis } from 'ioredis';
import { z } from 'zod';
import { buildCatalog, seedDemoCatalog } from './app.js';
import { demoCatalog } from './demo.js';
import { tables } from './schema.js';

export const catalogEnvSchema = refuseLocalDefaults(
  baseEnvSchema.and(
    z.object({
      AMQP_URL: z.url({ protocol: /^amqps?$/ }),
      INTERNAL_IDENTITY_SECRET: z.string().min(16),
      EXAM_ID: z.string().min(1).default('EXAM-2026'),
      /** Creates the demo exam's 450 centres if the catalog is empty (local and demo only). */
      SEED_DEMO_CATALOG: z.stringbool().default(false),
    }),
  ),
  ['INTERNAL_IDENTITY_SECRET'],
);

export async function start(env: NodeJS.ProcessEnv = process.env): Promise<Component> {
  const config = loadConfig(catalogEnvSchema, env);
  const logger = createLogger({ service: 'catalog', level: config.LOG_LEVEL });
  const database = createDatabase({
    ...loadServiceDbEnv('catalog', env),
    tables,
    applicationName: 'catalog',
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
  const publisher = await connectBroker({ url: config.AMQP_URL, name: 'catalog-relay', logger });
  const outbox = new Outbox({ producer: 'catalog', clock });
  const relay = new OutboxRelay({
    database,
    channel: publisher.channel,
    producer: 'catalog',
    clock,
    logger,
  });
  relay.start();
  if (config.SEED_DEMO_CATALOG) {
    const seeded = await seedDemoCatalog(
      database.db,
      outbox,
      demoCatalog({ examId: config.EXAM_ID }),
    );
    if (seeded) logger.info('demo catalog seeded');
    relay.wake();
  }

  const health = new HealthRegistry(logger)
    .register('db', postgresCheck(database.pool))
    .register('redis', redisCheck(redis))
    .register('broker', brokerCheck(publisher.channel));
  const app = buildCatalog({
    db: database.db,
    clock,
    logger,
    identitySecret: config.INTERNAL_IDENTITY_SECRET,
    outbox,
    health,
    onCommitted: () => relay.wake(),
  });
  const server = await listen(app, config.PORT);
  logger.info({ port: config.PORT }, 'listening');

  return {
    name: 'catalog',
    async stop() {
      await closeServer(server);
      await relay.stop();
      await publisher.close();
      await clock.stop();
      subscriber.disconnect();
      await redis.quit();
      await database.close();
    },
  };
}
