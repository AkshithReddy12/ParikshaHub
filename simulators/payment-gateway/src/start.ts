import {
  baseEnvSchema,
  closeServer,
  createLogger,
  listen,
  loadConfig,
  type Component,
} from '@ph/platform';
import { z } from 'zod';
import { buildSimulator } from './app.js';

const envSchema = baseEnvSchema.and(
  z.object({
    /** The platform's payment callback, through the gateway. */
    PAYMENT_CALLBACK_URL: z.url(),
    GATEWAY_SIM_SECRET: z.string().min(16),
    SIM_TIMEOUT_MS: z.coerce.number().int().min(1).default(30_000),
    /** Where the checkout page sends the browser back to (the web app's fees page). */
    SIM_RETURN_URL: z.url().optional(),
  }),
);

export async function start(env: NodeJS.ProcessEnv = process.env): Promise<Component> {
  const config = loadConfig(envSchema, env);
  const logger = createLogger({ service: 'sim-payment-gateway', level: config.LOG_LEVEL });
  const { app } = buildSimulator({
    logger,
    callbackUrl: config.PAYMENT_CALLBACK_URL,
    secret: config.GATEWAY_SIM_SECRET,
    timeoutMs: config.SIM_TIMEOUT_MS,
    ...(config.SIM_RETURN_URL ? { returnUrl: config.SIM_RETURN_URL } : {}),
  });
  const server = await listen(app, config.PORT);
  logger.info({ port: config.PORT }, 'listening');
  return { name: 'sim-payment-gateway', stop: () => closeServer(server) };
}
