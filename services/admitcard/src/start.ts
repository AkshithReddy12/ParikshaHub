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
import { buildAdmitCard } from './app.js';
import { QUEUES, cardJobs, reconcileCards } from './cards.js';
import { PROJECTED_EVENTS, project } from './projections.js';
import { tables } from './schema.js';
import { S3CardStore } from './storage.js';

const s3Env = {
  S3_ENDPOINT: z.url(),
  S3_PUBLIC_ENDPOINT: z.url(),
  S3_REGION: z.string().default('us-east-1'),
  S3_FORCE_PATH_STYLE: z.stringbool().default(true),
  S3_ACCESS_KEY: z.string().min(1),
  S3_SECRET_KEY: z.string().min(1),
  S3_BUCKET_CARDS: z.string().default('ph-cards'),
  S3_BUCKET_APPLICATION: z.string().default('ph-application'),
};

export const admitCardEnvSchema = refuseLocalDefaults(
  baseEnvSchema.and(
    z.object({
      AMQP_URL: z.url({ protocol: /^amqps?$/ }),
      INTERNAL_IDENTITY_SECRET: z.string().min(16),
      /** Signs the QR tokens printed on cards; only admitcard holds it. */
      CARD_QR_SECRET: z.string().min(16),
      ADMITCARD_QUEUE: z.string().default('admitcard.events'),
      /** How often the gap checker runs (FR-CARD-005). */
      CARD_RECONCILE_INTERVAL_MS: z.coerce.number().int().min(1_000).default(60_000),
      /** A card QUEUED or GENERATING this long, with the card queues empty, has its job resent. */
      CARD_STALE_AFTER_MS: z.coerce.number().int().min(1_000).default(600_000),
      ...s3Env,
    }),
  ),
  ['INTERNAL_IDENTITY_SECRET', 'CARD_QR_SECRET', 'S3_SECRET_KEY'],
);

export const cardWorkerEnvSchema = refuseLocalDefaults(
  baseEnvSchema.and(
    z.object({
      AMQP_URL: z.url({ protocol: /^amqps?$/ }),
      CARD_QR_SECRET: z.string().min(16),
      /** Cards drawn at once from `cards.bulk` per worker (events.md §3). */
      CARD_BULK_PREFETCH: z.coerce.number().int().min(1).max(32).default(4),
      ...s3Env,
    }),
  ),
  ['CARD_QR_SECRET', 'S3_SECRET_KEY'],
);

const EVENT_RETRY_MS = [5_000, 30_000, 300_000];
/** events.md §3: cards.priority and cards.bulk retry after 5 s, 30 s, 5 min, then cards DLQ. */
const CARD_RETRY_MS = [5_000, 30_000, 300_000];

type Config = z.output<typeof baseEnvSchema> &
  z.output<z.ZodObject<typeof s3Env>> & {
    AMQP_URL: string;
  };

async function foundations(env: NodeJS.ProcessEnv, name: string, config: Config) {
  const logger = createLogger({ service: name, level: config.LOG_LEVEL });
  const database = createDatabase({
    ...loadServiceDbEnv('admitcard', env),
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
  const brokers = [
    await connectBroker({ url: config.AMQP_URL, name: `${name}-consumer`, logger }),
    await connectBroker({ url: config.AMQP_URL, name: `${name}-priority`, logger }),
  ] as const;
  // Declared by both components: the API (and its reconciler) sends to them, the worker consumes them.
  const cardQueues = {
    priority: { name: QUEUES.priority, retryDelaysMs: CARD_RETRY_MS },
    bulk: { name: QUEUES.bulk, retryDelaysMs: CARD_RETRY_MS },
  };
  for (const queue of Object.values(cardQueues)) {
    await declareQueue(brokers[0].channel, queue, [
      { exchange: EXCHANGES.jobs, routingKeys: [queue.name] },
    ]);
  }
  const outbox = new Outbox({ producer: 'admitcard', clock });
  const relay = new OutboxRelay({
    database,
    channel: publisher.channel,
    producer: 'admitcard',
    clock,
    logger,
  });
  relay.start();
  const health = new HealthRegistry(logger)
    .register('db', postgresCheck(database.pool))
    .register('redis', redisCheck(redis))
    .register('broker', brokerCheck(publisher.channel));
  const store = new S3CardStore({
    endpoint: config.S3_ENDPOINT,
    publicEndpoint: config.S3_PUBLIC_ENDPOINT,
    region: config.S3_REGION,
    forcePathStyle: config.S3_FORCE_PATH_STYLE,
    accessKeyId: config.S3_ACCESS_KEY,
    secretAccessKey: config.S3_SECRET_KEY,
    cardsBucket: config.S3_BUCKET_CARDS,
    uploadsBucket: config.S3_BUCKET_APPLICATION,
  });
  const close = async () => {
    await relay.stop();
    for (const broker of brokers) await broker.close();
    await publisher.close();
    await clock.stop();
    subscriber.disconnect();
    await redis.quit();
    await database.close();
  };
  return { logger, database, clock, brokers, outbox, relay, health, store, cardQueues, close };
}

/** The admit-card API, the projections, and the gap checker. */
export async function start(env: NodeJS.ProcessEnv = process.env): Promise<Component> {
  const config = loadConfig(admitCardEnvSchema, env);
  const f = await foundations(env, 'admitcard', config);
  const channel = f.brokers[0].channel;
  const queue = { name: config.ADMITCARD_QUEUE, retryDelaysMs: EVENT_RETRY_MS };
  await declareQueue(channel, queue, [
    { exchange: EXCHANGES.events, routingKeys: PROJECTED_EVENTS },
  ]);
  const consumer = await consume({
    channel,
    queue,
    database: f.database,
    clock: f.clock,
    logger: f.logger,
    prefetch: 50,
    handler: project,
  });

  // The gap checker: one pass at a time, every interval and right after a release.
  let running: Promise<unknown> | undefined;
  const reconcile = () => {
    running ??= reconcileCards({
      database: f.database,
      clock: f.clock,
      outbox: f.outbox,
      logger: f.logger,
      qrSecret: config.CARD_QR_SECRET,
      staleAfterMs: config.CARD_STALE_AFTER_MS,
      queuedMessages: async () => {
        const [p, b] = await Promise.all([
          channel.checkQueue(QUEUES.priority),
          channel.checkQueue(QUEUES.bulk),
        ]);
        return p.messageCount + b.messageCount;
      },
    })
      .then(() => f.relay.wake())
      .catch((err: unknown) => f.logger.error({ err }, 'card reconciler failed'))
      .finally(() => {
        running = undefined;
      });
  };
  const timer = setInterval(reconcile, config.CARD_RECONCILE_INTERVAL_MS);

  const app = buildAdmitCard({
    db: f.database.db,
    clock: f.clock,
    logger: f.logger,
    identitySecret: config.INTERNAL_IDENTITY_SECRET,
    store: f.store,
    health: f.health,
    onReleased: reconcile,
  });
  const server = await listen(app, config.PORT);
  f.logger.info({ port: config.PORT }, 'listening');
  return {
    name: 'admitcard',
    async stop() {
      clearInterval(timer);
      await closeServer(server);
      await running;
      await consumer.stop();
      await f.close();
    },
  };
}

/** card-worker: GenerateCard from `cards.priority` (served first, its own consumer) and `cards.bulk`. */
export async function startWorker(env: NodeJS.ProcessEnv = process.env): Promise<Component> {
  const config = loadConfig(cardWorkerEnvSchema, env);
  const f = await foundations(env, 'card-worker', config);
  const handler = cardJobs({
    database: f.database,
    clock: f.clock,
    logger: f.logger,
    outbox: f.outbox,
    store: f.store,
    qrSecret: config.CARD_QR_SECRET,
  });
  const common = { database: f.database, clock: f.clock, logger: f.logger, handler };
  const priority = await consume({
    ...common,
    channel: f.brokers[1].channel,
    queue: f.cardQueues.priority,
    prefetch: 1,
  });
  const bulk = await consume({
    ...common,
    channel: f.brokers[0].channel,
    queue: f.cardQueues.bulk,
    prefetch: config.CARD_BULK_PREFETCH,
  });
  const app = createHttpApp({ logger: f.logger, health: f.health }, () => undefined);
  const server = await listen(app, config.PORT);
  return {
    name: 'card-worker',
    async stop() {
      await closeServer(server);
      await bulk.stop();
      await priority.stop();
      await f.close();
    },
  };
}
