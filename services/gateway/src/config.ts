import { baseEnvSchema, loadServiceDbEnv } from '@ph/platform';
import { z } from 'zod';

const url = z.url({ protocol: /^https?$/ });

export const gatewayEnvSchema = baseEnvSchema
  .and(
    z.object({
      /** HMAC key for the identity headers the gateway signs and services verify. */
      INTERNAL_IDENTITY_SECRET: z.string().min(16),
      SESSION_TTL_MINUTES: z.coerce
        .number()
        .int()
        .min(1)
        .max(24 * 60)
        .default(60),
      /** Behind Caddy on the demo: take the client address from X-Forwarded-For. Off locally, where it is spoofable. */
      TRUST_PROXY: z.stringbool().default(false),
      /** Requests per minute per client address, across the API. */
      RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(600),
      /** Login attempts per minute per client address. */
      LOGIN_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(10),
      /** Upstream services. */
      ECHO_URL: url.optional(),
      /** Simulator control APIs, for PUT /test/faults/{simulator}. */
      SIMULATOR_URL_PAYMENT: url.optional(),
      SIMULATOR_URL_SMS: url.optional(),
      SIMULATOR_URL_WHATSAPP: url.optional(),
      SIMULATOR_URL_HUB: url.optional(),
      SIMULATOR_URL_DEPARTMENT: url.optional(),
      /** Create one login per role on start (local and demo only). */
      SEED_DEMO_USERS: z.stringbool().default(false),
      DEMO_PASSWORD: z.string().min(10).optional(),
    }),
  )
  .refine((env) => !(env.NODE_ENV === 'production' && env.SEED_DEMO_USERS), {
    path: ['SEED_DEMO_USERS'],
    message: 'must be false when NODE_ENV=production',
  })
  .refine((env) => !env.SEED_DEMO_USERS || env.DEMO_PASSWORD !== undefined, {
    path: ['DEMO_PASSWORD'],
    message: 'is required when SEED_DEMO_USERS=true',
  });
export type GatewayConfig = z.output<typeof gatewayEnvSchema>;

export const loadDbEnv = (env = process.env) => loadServiceDbEnv('gateway', env);
