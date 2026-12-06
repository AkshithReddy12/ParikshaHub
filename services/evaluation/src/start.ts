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
import { buildEvaluation } from './app.js';
import { CHUNK_SIZE, SCORING_QUEUE, SCORING_RETRY_MS, scoringJobs } from './evaluation.js';
import { PROJECTED_EVENTS, project } from './projections.js';
import { tables } from './schema.js';

/** Projection events: 5 s, 30 s, 5 min, then `evaluation.events.dlq`. */
const EVENT_RETRY_MS = [5_000, 30_000, 300_000];

const common = {
  AMQP_URL: z.url({ protocol: /^amqps?$/ }),
  /** Sheets per scoring chunk (events.md §3). */
  SCORING_CHUNK_SIZE: z.coerce.number().int().min(1).max(10_000).default(CHUNK_SIZE),
};

export const evaluationEnvSchema = refuseLocalDefaults(
  baseEnvSchema.and(
    z.object({
      ...common,
      INTERNAL_IDENTITY_SECRET: z.string().min(16),
      EVALUATION_QUEUE: z.string().default('evaluation.events'),
    }),
  ),
  ['INTERNAL_IDENTITY_SECRET'],
);

export const scoringWorkerEnvSchema = baseEnvSchema.and(z.object(common));

type Config = z.output<typeof baseEnvSchema> & { AMQP_URL: string; SCORING_CHUNK_SIZE: number };

async function foundations(env: NodeJS.ProcessEnv, name: string, config: Config) {
  const logger = createLogger({ service: name, level: config.LOG_LEVEL });
  const database = createDatabase({
    ...loadServiceDbEnv('evaluation', env),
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
  // Declared by both: the API and its projections send ScoreChunk jobs, the worker consumes them.
  const scoringQueue = { name: SCORING_QUEUE, retryDelaysMs: SCORING_RETRY_MS };
  await declareQueue(consumer.channel, scoringQueue, [
    { exchange: EXCHANGES.jobs, routingKeys: [SCORING_QUEUE] },
  ]);
  const outbox = new Outbox({ producer: 'evaluation', clock });
  const relay = new OutboxRelay({
    database,
    channel: publisher.channel,
    producer: 'evaluation',
    clock,
    logger,
  });
  relay.start();
  const health = new HealthRegistry(logger)
    .register('db', postgresCheck(database.pool))
    .register('redis', redisCheck(redis))
    .register('broker', brokerCheck(publisher.channel));
  const deps = { clock, logger, outbox, chunkSize: config.SCORING_CHUNK_SIZE };
  const close = async () => {
    await relay.stop();
    await consumer.close();
    await publisher.close();
    await clock.stop();
    subscriber.disconnect();
    await redis.quit();
    await database.close();
  };
  return { logger, database, clock, consumer, relay, health, scoringQueue, deps, close };
}

/** The evaluation API and its projections (candidates, accepted sheets). */
export async function start(env: NodeJS.ProcessEnv = process.env): Promise<Component> {
  const config = loadConfig(evaluationEnvSchema, env);
  const f = await foundations(env, 'evaluation', config);
  const queue = { name: config.EVALUATION_QUEUE, retryDelaysMs: EVENT_RETRY_MS };
  await declareQueue(f.consumer.channel, queue, [
    { exchange: EXCHANGES.events, routingKeys: PROJECTED_EVENTS },
  ]);
  const projections = await consume({
    channel: f.consumer.channel,
    queue,
    database: f.database,
    clock: f.clock,
    logger: f.logger,
    prefetch: 50,
    ordering: 'latest',
    handler: project(f.deps),
    onSettled: () => f.relay.wake(),
  });
  const app = buildEvaluation({
    ...f.deps,
    db: f.database.db,
    identitySecret: config.INTERNAL_IDENTITY_SECRET,
    health: f.health,
    onRecorded: () => f.relay.wake(),
  });
  const server = await listen(app, config.PORT);
  f.logger.info({ port: config.PORT }, 'listening');
  return {
    name: 'evaluation',
    async stop() {
      await closeServer(server);
      await projections.stop();
      await f.close();
    },
  };
}

/** scoring-worker: ScoreChunk and Normalise from `scoring.chunks`, one at a time per worker. */
export async function startWorker(env: NodeJS.ProcessEnv = process.env): Promise<Component> {
  const config = loadConfig(scoringWorkerEnvSchema, env);
  const f = await foundations(env, 'scoring-worker', config);
  const consumer = await consume({
    channel: f.consumer.channel,
    queue: f.scoringQueue,
    database: f.database,
    clock: f.clock,
    logger: f.logger,
    prefetch: 1,
    handler: scoringJobs(f.deps),
    onSettled: () => f.relay.wake(),
  });
  const app = createHttpApp({ logger: f.logger, health: f.health }, () => undefined);
  const server = await listen(app, config.PORT);
  return {
    name: 'scoring-worker',
    async stop() {
      await closeServer(server);
      await consumer.stop();
      await f.close();
    },
  };
}
