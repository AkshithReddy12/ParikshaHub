import { fileURLToPath } from 'node:url';
import {
  HealthRegistry,
  closeServer,
  listen,
  RedisClock,
  createDatabase,
  createLogger,
  loadConfig,
  postgresCheck,
  redisCheck,
  runMigrations,
  systemClock,
  type Component,
} from '@ph/platform';
import { Redis } from 'ioredis';
import { buildGateway } from './app.js';
import { gatewayEnvSchema, loadDbEnv } from './config.js';
import { tables } from './schema.js';
import { seedDemoUsers } from './seed.js';
import { Sessions } from './sessions.js';

export async function start(env: NodeJS.ProcessEnv = process.env): Promise<Component> {
  const config = loadConfig(gatewayEnvSchema, env);
  const dbEnv = loadDbEnv(env);
  const logger = createLogger({ service: 'gateway', level: config.LOG_LEVEL });

  const database = createDatabase({ ...dbEnv, tables, applicationName: 'gateway', logger });
  await runMigrations(database, fileURLToPath(new URL('../drizzle', import.meta.url)));
  if (config.SEED_DEMO_USERS && config.DEMO_PASSWORD) {
    await seedDemoUsers(database.db, config.DEMO_PASSWORD);
  }

  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 2 });
  const subscriber = new Redis(config.REDIS_URL);
  const clock = await RedisClock.start({
    redis,
    subscriber,
    allowOverride: config.TEST_CONTROL_ENABLED,
    logger,
  });

  const health = new HealthRegistry(logger)
    .register('db', postgresCheck(database.pool))
    .register('redis', redisCheck(redis));
  const sessions = new Sessions(database.db, systemClock, config.SESSION_TTL_MINUTES * 60_000);
  const app = buildGateway({ config, logger, sessions, health, clock, redis });
  const server = await listen(app, config.PORT);
  logger.info({ port: config.PORT }, 'listening');

  return {
    name: 'gateway',
    async stop() {
      await closeServer(server);
      await clock.stop();
      subscriber.disconnect();
      await redis.quit();
      await database.close();
    },
  };
}
