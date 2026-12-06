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
import { buildAllocation } from './app.js';
import { PROJECTED_EVENTS, project } from './projections.js';
import { QUEUES, allocationJobs } from './runs.js';
import { tables } from './schema.js';
import { S3SnapshotStore } from './storage.js';

export const allocationEnvSchema = refuseLocalDefaults(
  baseEnvSchema.and(
    z.object({
      AMQP_URL: z.url({ protocol: /^amqps?$/ }),
      INTERNAL_IDENTITY_SECRET: z.string().min(16),
      ALLOCATION_QUEUE: z.string().default('allocation.events'),
    }),
  ),
  ['INTERNAL_IDENTITY_SECRET'],
);

export const allocationWorkerEnvSchema = refuseLocalDefaults(
  baseEnvSchema.and(
    z.object({
      AMQP_URL: z.url({ protocol: /^amqps?$/ }),
      S3_ENDPOINT: z.url(),
      S3_REGION: z.string().default('us-east-1'),
      S3_FORCE_PATH_STYLE: z.stringbool().default(true),
      S3_ACCESS_KEY: z.string().min(1),
      S3_SECRET_KEY: z.string().min(1),
      S3_BUCKET_ALLOCATION: z.string().default('ph-allocation'),
      /** Placements written per transaction. */
      ALLOCATION_CHUNK_SIZE: z.coerce.number().int().min(100).max(20_000).default(5_000),
    }),
  ),
  ['S3_SECRET_KEY'],
);

const EVENT_RETRY_MS = [5_000, 30_000, 300_000];
/** events.md §3: allocation.runs, 30 s ×3. */
const RUN_RETRY_MS = [30_000, 30_000, 30_000];

async function foundations(
  env: NodeJS.ProcessEnv,
  name: string,
  config: z.output<typeof baseEnvSchema> & { AMQP_URL: string },
) {
  const logger = createLogger({ service: name, level: config.LOG_LEVEL });
  const database = createDatabase({
    ...loadServiceDbEnv('allocation', env),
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
  const consumerBroker = await connectBroker({
    url: config.AMQP_URL,
    name: `${name}-consumer`,
    logger,
  });
  // Declared by both components: the API sends to it, the worker consumes it (events.md §4.1).
  const runsQueue = { name: QUEUES.runs, retryDelaysMs: RUN_RETRY_MS };
  await declareQueue(consumerBroker.channel, runsQueue, [
    { exchange: EXCHANGES.jobs, routingKeys: [QUEUES.runs] },
  ]);
  const outbox = new Outbox({ producer: 'allocation', clock });
  const relay = new OutboxRelay({
    database,
    channel: publisher.channel,
    producer: 'allocation',
    clock,
    logger,
  });
  relay.start();
  const health = new HealthRegistry(logger)
    .register('db', postgresCheck(database.pool))
    .register('redis', redisCheck(redis))
    .register('broker', brokerCheck(publisher.channel));
  const close = async () => {
    await relay.stop();
    await consumerBroker.close();
    await publisher.close();
    await clock.stop();
    subscriber.disconnect();
    await redis.quit();
    await database.close();
  };
  return { logger, database, clock, consumerBroker, outbox, relay, health, runsQueue, close };
}

/** The allocation API and the projections from application, payment and catalog events. */
export async function start(env: NodeJS.ProcessEnv = process.env): Promise<Component> {
  const config = loadConfig(allocationEnvSchema, env);
  const f = await foundations(env, 'allocation', config);
  const queue = { name: config.ALLOCATION_QUEUE, retryDelaysMs: EVENT_RETRY_MS };
  await declareQueue(f.consumerBroker.channel, queue, [
    { exchange: EXCHANGES.events, routingKeys: PROJECTED_EVENTS },
  ]);
  const consumer = await consume({
    channel: f.consumerBroker.channel,
    queue,
    database: f.database,
    clock: f.clock,
    logger: f.logger,
    prefetch: 50,
    handler: project({ outbox: f.outbox, clock: f.clock }),
  });
  const app = buildAllocation({
    db: f.database.db,
    clock: f.clock,
    logger: f.logger,
    identitySecret: config.INTERNAL_IDENTITY_SECRET,
    outbox: f.outbox,
    health: f.health,
    onCommitted: () => f.relay.wake(),
  });
  const server = await listen(app, config.PORT);
  f.logger.info({ port: config.PORT }, 'listening');
  return {
    name: 'allocation',
    async stop() {
      await closeServer(server);
      await consumer.stop();
      await f.close();
    },
  };
}

/** allocation-worker: RunAllocation and PublishAllocations, one at a time (queue allocation.runs). */
export async function startWorker(env: NodeJS.ProcessEnv = process.env): Promise<Component> {
  const config = loadConfig(allocationWorkerEnvSchema, env);
  const f = await foundations(env, 'allocation-worker', config);
  const consumer = await consume({
    channel: f.consumerBroker.channel,
    queue: f.runsQueue,
    database: f.database,
    clock: f.clock,
    logger: f.logger,
    prefetch: 1,
    handler: allocationJobs({
      database: f.database,
      clock: f.clock,
      logger: f.logger,
      outbox: f.outbox,
      store: new S3SnapshotStore({
        endpoint: config.S3_ENDPOINT,
        region: config.S3_REGION,
        forcePathStyle: config.S3_FORCE_PATH_STYLE,
        accessKeyId: config.S3_ACCESS_KEY,
        secretAccessKey: config.S3_SECRET_KEY,
        bucket: config.S3_BUCKET_ALLOCATION,
      }),
      chunkSize: config.ALLOCATION_CHUNK_SIZE,
      onChunkCommitted: () => f.relay.wake(),
    }),
  });
  const app = createHttpApp({ logger: f.logger, health: f.health }, () => undefined);
  const server = await listen(app, config.PORT);
  return {
    name: 'allocation-worker',
    async stop() {
      await closeServer(server);
      // Let a run in progress finish (compose gives 3 minutes). If it is cut off anyway, the chunk in flight rolls
      // back and the redelivered job resumes after the last committed chunk.
      await consumer.stop(150_000);
      await f.close();
    },
  };
}
