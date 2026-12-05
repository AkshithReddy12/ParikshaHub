import { fileURLToPath } from 'node:url';
import {
  FieldCipher,
  HealthRegistry,
  RedisClock,
  baseEnvSchema,
  refuseLocalDefaults,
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
import { applyFeeStatus, buildApplication } from './app.js';
import { seedDemoExam } from './seed.js';
import { tables } from './schema.js';
import { S3Store } from './storage.js';

const key = z.string().min(32);

export const applicationEnvSchema = refuseLocalDefaults(
  baseEnvSchema.and(
    z.object({
      AMQP_URL: z.url({ protocol: /^amqps?$/ }),
      INTERNAL_IDENTITY_SECRET: z.string().min(16),
      /** 32-byte keys (64 hex characters or base64). The mobile key is shared with notification only. */
      MOBILE_ENCRYPTION_KEY: key,
      FIELD_ENCRYPTION_KEY: key,
      EXAM_ID: z.string().min(1).default('EXAM-2026'),
      /** Creates the demo exam's application window and document types if missing (local and demo only). */
      SEED_DEMO_EXAM: z.stringbool().default(false),
      S3_ENDPOINT: z.url(),
      S3_PUBLIC_ENDPOINT: z.url(),
      S3_REGION: z.string().default('us-east-1'),
      S3_FORCE_PATH_STYLE: z.stringbool().default(true),
      S3_ACCESS_KEY: z.string().min(1),
      S3_SECRET_KEY: z.string().min(1),
      S3_BUCKET_APPLICATION: z.string().default('ph-application'),
      APPLICATION_QUEUE: z.string().default('application.events'),
    }),
  ),
  ['INTERNAL_IDENTITY_SECRET', 'MOBILE_ENCRYPTION_KEY', 'FIELD_ENCRYPTION_KEY', 'S3_SECRET_KEY'],
);

const RETRY_DELAYS_MS = [5_000, 30_000, 300_000];

export async function start(env: NodeJS.ProcessEnv = process.env): Promise<Component> {
  const config = loadConfig(applicationEnvSchema, env);
  const logger = createLogger({ service: 'application', level: config.LOG_LEVEL });
  const database = createDatabase({
    ...loadServiceDbEnv('application', env),
    tables,
    applicationName: 'application',
    logger,
  });
  await runPlatformMigrations(database);
  await runMigrations(database, fileURLToPath(new URL('../drizzle', import.meta.url)));
  if (config.SEED_DEMO_EXAM) await seedDemoExam(database.db, config.EXAM_ID);

  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 2 });
  const subscriber = new Redis(config.REDIS_URL);
  const clock = await RedisClock.start({
    redis,
    subscriber,
    allowOverride: config.TEST_CONTROL_ENABLED,
    logger,
  });

  const publisher = await connectBroker({
    url: config.AMQP_URL,
    name: 'application-relay',
    logger,
  });
  const consumerBroker = await connectBroker({
    url: config.AMQP_URL,
    name: 'application-consumer',
    logger,
  });
  const queue = { name: config.APPLICATION_QUEUE, retryDelaysMs: RETRY_DELAYS_MS };
  await declareQueue(consumerBroker.channel, queue, [
    { exchange: EXCHANGES.events, routingKeys: ['payment.FeePaid.v1', 'payment.FeeWaived.v1'] },
  ]);
  const relay = new OutboxRelay({
    database,
    channel: publisher.channel,
    producer: 'application',
    clock,
    logger,
  });
  relay.start();
  const paid = applyFeeStatus('PAID');
  const waived = applyFeeStatus('WAIVED');
  const consumer = await consume({
    channel: consumerBroker.channel,
    queue,
    database,
    clock,
    logger,
    prefetch: 50,
    handler: (envelope, context) =>
      (envelope.type === 'FeeWaived' ? waived : paid)(envelope, context),
  });

  const health = new HealthRegistry(logger)
    .register('db', postgresCheck(database.pool))
    .register('redis', redisCheck(redis))
    .register('broker', brokerCheck(publisher.channel));
  const app = buildApplication({
    db: database.db,
    clock,
    logger,
    identitySecret: config.INTERNAL_IDENTITY_SECRET,
    outbox: new Outbox({ producer: 'application', clock }),
    store: new S3Store({
      endpoint: config.S3_ENDPOINT,
      publicEndpoint: config.S3_PUBLIC_ENDPOINT,
      region: config.S3_REGION,
      forcePathStyle: config.S3_FORCE_PATH_STYLE,
      accessKeyId: config.S3_ACCESS_KEY,
      secretAccessKey: config.S3_SECRET_KEY,
      bucket: config.S3_BUCKET_APPLICATION,
    }),
    mobileCipher: new FieldCipher(config.MOBILE_ENCRYPTION_KEY),
    idCipher: new FieldCipher(config.FIELD_ENCRYPTION_KEY),
    examId: config.EXAM_ID,
    health,
    onCommitted: () => relay.wake(),
  });
  const server = await listen(app, config.PORT);
  logger.info({ port: config.PORT }, 'listening');

  return {
    name: 'application',
    async stop() {
      await closeServer(server);
      await consumer.stop();
      await relay.stop();
      await consumerBroker.close();
      await publisher.close();
      await clock.stop();
      subscriber.disconnect();
      await redis.quit();
      await database.close();
    },
  };
}
