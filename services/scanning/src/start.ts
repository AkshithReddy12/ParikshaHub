import { fileURLToPath } from 'node:url';
import {
  HealthRegistry,
  RedisClock,
  baseEnvSchema,
  closeServer,
  createDatabase,
  createHttpApp,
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
import { buildScanning } from './app.js';
import { INGEST_QUEUE, INGEST_RETRY_MS, ingestJobs } from './ingest.js';
import { tables } from './schema.js';
import { S3SheetStore } from './storage.js';

const s3Env = {
  S3_ENDPOINT: z.url(),
  S3_REGION: z.string().default('us-east-1'),
  S3_FORCE_PATH_STYLE: z.stringbool().default(true),
  S3_ACCESS_KEY: z.string().min(1),
  S3_SECRET_KEY: z.string().min(1),
  S3_BUCKET_SCANNING: z.string().default('ph-scanning'),
};

export const scanningEnvSchema = refuseLocalDefaults(
  baseEnvSchema.and(
    z.object({
      AMQP_URL: z.url({ protocol: /^amqps?$/ }),
      INTERNAL_IDENTITY_SECRET: z.string().min(16),
      ...s3Env,
    }),
  ),
  ['INTERNAL_IDENTITY_SECRET', 'S3_SECRET_KEY'],
);

export const ingestWorkerEnvSchema = refuseLocalDefaults(
  baseEnvSchema.and(
    z.object({
      AMQP_URL: z.url({ protocol: /^amqps?$/ }),
      /** Sheets ingested at once per worker (events.md §3). */
      INGEST_PREFETCH: z.coerce.number().int().min(1).max(64).default(8),
      ...s3Env,
    }),
  ),
  ['S3_SECRET_KEY'],
);

type Config = z.output<typeof baseEnvSchema> &
  z.output<z.ZodObject<typeof s3Env>> & {
    AMQP_URL: string;
  };

async function foundations(env: NodeJS.ProcessEnv, name: string, config: Config) {
  const logger = createLogger({ service: name, level: config.LOG_LEVEL });
  const database = createDatabase({
    ...loadServiceDbEnv('scanning', env),
    tables,
    applicationName: name,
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
  const publisher = await connectBroker({ url: config.AMQP_URL, name: `${name}-relay`, logger });
  const consumer = await connectBroker({ url: config.AMQP_URL, name: `${name}-consumer`, logger });
  // Declared by both: the API sends IngestSheet jobs, the worker consumes them.
  const ingestQueue = { name: INGEST_QUEUE, retryDelaysMs: INGEST_RETRY_MS };
  await declareQueue(consumer.channel, ingestQueue, [
    { exchange: EXCHANGES.jobs, routingKeys: [INGEST_QUEUE] },
  ]);
  const outbox = new Outbox({ producer: 'scanning', clock });
  const relay = new OutboxRelay({
    database,
    channel: publisher.channel,
    producer: 'scanning',
    clock,
    logger,
  });
  relay.start();
  const health = new HealthRegistry(logger)
    .register('db', postgresCheck(database.pool))
    .register('redis', redisCheck(redis))
    .register('broker', brokerCheck(publisher.channel));
  const store = new S3SheetStore({
    endpoint: config.S3_ENDPOINT,
    region: config.S3_REGION,
    forcePathStyle: config.S3_FORCE_PATH_STYLE,
    accessKeyId: config.S3_ACCESS_KEY,
    secretAccessKey: config.S3_SECRET_KEY,
    bucket: config.S3_BUCKET_SCANNING,
  });
  const close = async () => {
    await relay.stop();
    await consumer.close();
    await publisher.close();
    await clock.stop();
    subscriber.disconnect();
    await redis.quit();
    await database.close();
  };
  return { logger, database, clock, consumer, outbox, relay, health, store, ingestQueue, close };
}

/** The scanning hub API. */
export async function start(env: NodeJS.ProcessEnv = process.env): Promise<Component> {
  const config = loadConfig(scanningEnvSchema, env);
  const f = await foundations(env, 'scanning', config);
  const app = buildScanning({
    db: f.database.db,
    clock: f.clock,
    logger: f.logger,
    identitySecret: config.INTERNAL_IDENTITY_SECRET,
    outbox: f.outbox,
    store: f.store,
    health: f.health,
    onRecorded: () => f.relay.wake(),
  });
  const server = await listen(app, config.PORT);
  f.logger.info({ port: config.PORT }, 'listening');
  return {
    name: 'scanning',
    async stop() {
      await closeServer(server);
      await f.close();
    },
  };
}

/** ingest-worker: IngestSheet from `scan.ingest`. */
export async function startWorker(env: NodeJS.ProcessEnv = process.env): Promise<Component> {
  const config = loadConfig(ingestWorkerEnvSchema, env);
  const f = await foundations(env, 'ingest-worker', config);
  const consumer = await consume({
    channel: f.consumer.channel,
    queue: f.ingestQueue,
    database: f.database,
    clock: f.clock,
    logger: f.logger,
    prefetch: config.INGEST_PREFETCH,
    handler: ingestJobs({
      clock: f.clock,
      logger: f.logger,
      outbox: f.outbox,
      store: f.store,
    }),
  });
  const app = createHttpApp({ logger: f.logger, health: f.health }, () => undefined);
  const server = await listen(app, config.PORT);
  return {
    name: 'ingest-worker',
    async stop() {
      await closeServer(server);
      await consumer.stop();
      await f.close();
    },
  };
}
