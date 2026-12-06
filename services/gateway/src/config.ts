import { baseEnvSchema, loadServiceDbEnv } from '@ph/platform';
import { z } from 'zod';

const url = z.url({ protocol: /^https?$/ });

/** The local defaults in docker-compose.yml. A deployment (behind a proxy) must replace both. */
export const LOCAL_DEMO_PASSWORD = 'parikshahub-demo';
export const LOCAL_IDENTITY_SECRET = 'local-internal-identity-secret';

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
      /**
       * Behind Caddy on the demo: the client address is the one Caddy appended to X-Forwarded-For (one trusted hop).
       * Off locally, where the header is the client's own. Also marks a deployment: local default secrets are refused.
       */
      TRUST_PROXY: z.stringbool().default(false),
      /** Requests per minute per client address, across the API. */
      RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(600),
      /** Login attempts per minute per client address. */
      LOGIN_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(10),
      /** Public checks (QR) per minute per client address, against token guessing (NFR-SEC-006). */
      PUBLIC_CHECK_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(30),
      /** Upstream services. */
      ECHO_URL: url.optional(),
      APPLICATION_URL: url.optional(),
      PAYMENT_URL: url.optional(),
      CATALOG_URL: url.optional(),
      ALLOCATION_URL: url.optional(),
      ADMITCARD_URL: url.optional(),
      SCANNING_URL: url.optional(),
      EVALUATION_URL: url.optional(),
      PUBLIC_READ_URL: url.optional(),
      NOTIFICATION_URL: url.optional(),
      /** Simulator control APIs, for PUT /test/faults/{simulator}. */
      SIMULATOR_URL_PAYMENT: url.optional(),
      SIMULATOR_URL_SMS: url.optional(),
      SIMULATOR_URL_WHATSAPP: url.optional(),
      SIMULATOR_URL_HUB: url.optional(),
      SIMULATOR_URL_DEPARTMENT: url.optional(),
      /** The built web app (apps/web/dist) to serve on this origin; the API alone when unset. */
      WEB_DIST: z.string().min(1).optional(),
      /**
       * Origins the web app may call besides its own (comma-separated): the object store's public address, where the
       * browser PUTs uploads to presigned URLs.
       */
      WEB_CONNECT_SRC: z
        .string()
        .optional()
        .transform((v) =>
          (v ?? '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        )
        .pipe(z.array(z.url({ protocol: /^https?$/ }).transform((u) => new URL(u).origin))),
      /** Create one login per role on start (local and demo only). */
      SEED_DEMO_USERS: z.stringbool().default(false),
      DEMO_PASSWORD: z.string().min(10).optional(),
    }),
  )
  .refine((env) => !(env.NODE_ENV === 'production' && env.SEED_DEMO_USERS), {
    path: ['SEED_DEMO_USERS'],
    message: 'must be false when NODE_ENV=production',
  })
  .refine(
    (env) =>
      !(
        (env.TRUST_PROXY || env.DEPLOYED) &&
        env.INTERNAL_IDENTITY_SECRET === LOCAL_IDENTITY_SECRET
      ),
    {
      path: ['INTERNAL_IDENTITY_SECRET'],
      message: 'must not be the local default when deployed (TRUST_PROXY=true)',
    },
  )
  .refine(
    (env) =>
      !(
        (env.TRUST_PROXY || env.DEPLOYED) &&
        env.SEED_DEMO_USERS &&
        env.DEMO_PASSWORD === LOCAL_DEMO_PASSWORD
      ),
    {
      path: ['DEMO_PASSWORD'],
      message: 'must not be the local default when deployed (TRUST_PROXY=true)',
    },
  )
  .refine((env) => !env.SEED_DEMO_USERS || env.DEMO_PASSWORD !== undefined, {
    path: ['DEMO_PASSWORD'],
    message: 'is required when SEED_DEMO_USERS=true',
  });
export type GatewayConfig = z.output<typeof gatewayEnvSchema>;

export const loadDbEnv = (env = process.env) => loadServiceDbEnv('gateway', env);
