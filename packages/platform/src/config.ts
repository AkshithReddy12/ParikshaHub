import { z } from 'zod';

/** Thrown at start-up when the environment is missing or has malformed settings. Lists variable names only, never values. */
export class ConfigError extends Error {
  override readonly name = 'ConfigError';
  constructor(readonly problems: readonly string[]) {
    super(`Invalid configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  }
}

type Env = Readonly<Record<string, string | undefined>>;

/**
 * Validates `env` against `schema` and returns typed settings, or throws a ConfigError listing every problem at once.
 * Call it once at start-up so a bad deployment stops immediately instead of failing later.
 */
export function loadConfig<S extends z.ZodType>(schema: S, env: Env = process.env): z.output<S> {
  // Treat empty strings as unset, so `FOO=` in a .env file falls back to the default or is reported as missing.
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ''));
  const result = schema.safeParse(cleaned);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((issue) => {
        const path = issue.path.join('.') || '(root)';
        return issue.code === 'invalid_type' && issue.input === undefined
          ? `${path}: required`
          : `${path}: ${issue.message}`;
      }),
    );
  }
  return result.data;
}

const port = z.coerce.number().int().min(1).max(65535);
const flag = z.stringbool();
const postgresUrl = z.url({ protocol: /^postgres(ql)?$/, error: 'must be a postgres:// URL' });
const sqlIdentifier = z
  .string()
  .regex(/^[a-z_][a-z0-9_]{0,62}$/, 'must be a lowercase SQL identifier');

/** Settings every component reads. */
export const baseEnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    /** Enables the clock and fault-injection control APIs. */
    TEST_CONTROL_ENABLED: flag.default(false),
    PORT: port.default(3000),
    REDIS_URL: z.url({ protocol: /^rediss?$/, error: 'must be a redis:// URL' }),
  })
  .refine((env) => !(env.NODE_ENV === 'production' && env.TEST_CONTROL_ENABLED), {
    path: ['TEST_CONTROL_ENABLED'],
    message: 'must be false when NODE_ENV=production',
  });

export type BaseEnv = z.output<typeof baseEnvSchema>;

export interface ServiceDbEnv {
  readonly url: string;
  readonly schema: string;
}

/**
 * Reads one service's database settings: `DATABASE_URL_<SERVICE>` and `DB_SCHEMA_<SERVICE>` (default `public`).
 * Each service has its own login, so it can reach only its own database (ADR-002).
 */
export function loadServiceDbEnv(service: string, env: Env = process.env): ServiceDbEnv {
  const suffix = service.toUpperCase().replace(/[^A-Z0-9]/g, '_');
  const urlKey = `DATABASE_URL_${suffix}`;
  const schemaKey = `DB_SCHEMA_${suffix}`;
  const settings = loadConfig(
    z.object({ [urlKey]: postgresUrl, [schemaKey]: sqlIdentifier.default('public') }),
    env,
  );
  return { url: String(settings[urlKey]), schema: String(settings[schemaKey]) };
}
