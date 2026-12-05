import { fileURLToPath } from 'node:url';
import {
  HealthRegistry,
  RedisClock,
  baseEnvSchema,
  refuseLocalDefaults,
  closeServer,
  createHttpApp,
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
  Scheduler,
  brokerCheck,
  connectBroker,
  consume,
  declareQueue,
} from '@ph/platform/events';
import { Redis } from 'ioredis';
import { z } from 'zod';
import { buildPayment, createObligation, queryOrderStatus, reconcileRefund } from './app.js';
import { HttpPaymentGateway } from './gateway-client.js';
import { Ledger, QUEUES } from './ledger.js';
import { tables } from './schema.js';

export const paymentEnvSchema = refuseLocalDefaults(
  baseEnvSchema.and(
    z.object({
      AMQP_URL: z.url({ protocol: /^amqps?$/ }),
      INTERNAL_IDENTITY_SECRET: z.string().min(16),
      /** HMAC secret shared with the payment gateway for callbacks. */
      GATEWAY_SIM_SECRET: z.string().min(16),
      /** Server-to-server gateway API (status queries, refunds). */
      PAYMENT_GATEWAY_URL: z.url(),
      /** Where candidates are sent to pay. */
      PAYMENT_GATEWAY_PUBLIC_URL: z.url(),
      EXAM_FEE_PAISE: z.coerce.number().int().min(0).default(50_000),
      FEE_WAIVER_CATEGORIES: z.string().default('SC,ST'),
      ORDER_TTL_MINUTES: z.coerce.number().int().min(1).default(30),
      STATUS_CHECK_AFTER_SECONDS: z.coerce.number().int().min(1).default(120),
      LATE_CHECK_AFTER_MINUTES: z.coerce.number().int().min(1).default(120),
      PAYMENT_QUEUE: z.string().default('payment.events'),
    }),
  ),
  ['INTERNAL_IDENTITY_SECRET', 'GATEWAY_SIM_SECRET'],
);

const RETRY_DELAYS_MS = [5_000, 30_000, 300_000];

/** Shared by both components: database, clock, broker, ledger. */
async function foundations(env: NodeJS.ProcessEnv, name: string) {
  const config = loadConfig(paymentEnvSchema, env);
  const logger = createLogger({ service: name, level: config.LOG_LEVEL });
  const database = createDatabase({
    ...loadServiceDbEnv('payment', env),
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
  // Declared by every component that sends to them, so a job is never unroutable (events.md §4.1).
  const reconcileQueue = { name: QUEUES.reconcile, retryDelaysMs: [10_000, 60_000, 300_000] };
  const refundQueue = { name: QUEUES.refunds, retryDelaysMs: [10_000, 60_000, 300_000] };
  await declareQueue(consumerBroker.channel, reconcileQueue, [
    { exchange: EXCHANGES.jobs, routingKeys: [QUEUES.reconcile] },
  ]);
  await declareQueue(consumerBroker.channel, refundQueue, [
    { exchange: EXCHANGES.jobs, routingKeys: [QUEUES.refunds] },
  ]);
  const outbox = new Outbox({ producer: 'payment', clock });
  const relay = new OutboxRelay({
    database,
    channel: publisher.channel,
    producer: 'payment',
    clock,
    logger,
  });
  relay.start();
  const scheduler = new Scheduler({ database, outbox, clock, logger });
  const ledger = new Ledger({
    db: database.db,
    clock,
    outbox,
    scheduler,
    logger,
    lateCheckAfterMs: config.LATE_CHECK_AFTER_MINUTES * 60_000,
  });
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
  return {
    config,
    logger,
    database,
    clock,
    consumerBroker,
    outbox,
    relay,
    scheduler,
    ledger,
    health,
    reconcileQueue,
    refundQueue,
    close,
  };
}

/** The payment API, the ApplicationSubmitted consumer and the scheduler that releases status checks. */
export async function start(env: NodeJS.ProcessEnv = process.env): Promise<Component> {
  const f = await foundations(env, 'payment');
  const { config } = f;
  const settings = {
    examFeePaise: config.EXAM_FEE_PAISE,
    waiverCategories: config.FEE_WAIVER_CATEGORIES.split(',')
      .map((c) => c.trim())
      .filter(Boolean),
    orderTtlMs: config.ORDER_TTL_MINUTES * 60_000,
    statusCheckAfterMs: config.STATUS_CHECK_AFTER_SECONDS * 1000,
    gatewayPublicUrl: config.PAYMENT_GATEWAY_PUBLIC_URL.replace(/\/$/, ''),
  };
  const queue = { name: config.PAYMENT_QUEUE, retryDelaysMs: RETRY_DELAYS_MS };
  await declareQueue(f.consumerBroker.channel, queue, [
    { exchange: EXCHANGES.events, routingKeys: ['application.ApplicationSubmitted.v1'] },
  ]);
  const consumer = await consume({
    channel: f.consumerBroker.channel,
    queue,
    database: f.database,
    clock: f.clock,
    logger: f.logger,
    prefetch: 50,
    handler: createObligation({ outbox: f.outbox, settings }),
  });
  f.scheduler.start();
  const app = buildPayment({
    db: f.database.db,
    clock: f.clock,
    logger: f.logger,
    identitySecret: config.INTERNAL_IDENTITY_SECRET,
    callbackSecret: config.GATEWAY_SIM_SECRET,
    outbox: f.outbox,
    scheduler: f.scheduler,
    ledger: f.ledger,
    settings,
    health: f.health,
    onCommitted: () => f.relay.wake(),
  });
  const server = await listen(app, config.PORT);
  f.logger.info({ port: config.PORT }, 'listening');
  return {
    name: 'payment',
    async stop() {
      await closeServer(server);
      await consumer.stop();
      await f.scheduler.stop();
      await f.close();
    },
  };
}

/** payment-reconciler: status queries and refunds (events.md §3 payment.reconcile, refund.reconcile). */
export async function startReconciler(env: NodeJS.ProcessEnv = process.env): Promise<Component> {
  const f = await foundations(env, 'payment-reconciler');
  const gateway = new HttpPaymentGateway(f.config.PAYMENT_GATEWAY_URL.replace(/\/$/, ''));
  const queries = await consume({
    channel: f.consumerBroker.channel,
    queue: f.reconcileQueue,
    database: f.database,
    clock: f.clock,
    logger: f.logger,
    prefetch: 10,
    handler: queryOrderStatus({
      db: f.database.db,
      clock: f.clock,
      ledger: f.ledger,
      gateway,
      scheduler: f.scheduler,
      logger: f.logger,
      statusCheckAfterMs: f.config.STATUS_CHECK_AFTER_SECONDS * 1000,
    }),
  });
  const refunds = await consume({
    channel: f.consumerBroker.channel,
    queue: f.refundQueue,
    database: f.database,
    clock: f.clock,
    logger: f.logger,
    prefetch: 10,
    handler: reconcileRefund({
      db: f.database.db,
      clock: f.clock,
      ledger: f.ledger,
      gateway,
      scheduler: f.scheduler,
      logger: f.logger,
    }),
  });
  const app = createHttpApp({ logger: f.logger, health: f.health }, () => undefined);
  const server = await listen(app, f.config.PORT);
  return {
    name: 'payment-reconciler',
    async stop() {
      await closeServer(server);
      await queries.stop();
      await refunds.stop();
      await f.close();
    },
  };
}
