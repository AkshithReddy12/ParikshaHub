import type { Logger } from 'pino';

/** A running service or worker (ADR-010: each exports `start()` and the container runs the ones it lists). */
export interface Component {
  readonly name: string;
  /** Stops taking work, finishes in-flight work, closes connections. */
  stop(): Promise<void>;
}

export type ComponentStarter = (env: NodeJS.ProcessEnv) => Promise<Component>;

/**
 * The environment one component sees: `PORT_<NAME>` (e.g. `PORT_PUBLIC_READ`) becomes its `PORT`, so a bundle of
 * several components in one process gives each its own port (ADR-010).
 */
export function componentEnv(name: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const own = env[`PORT_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`];
  return own ? { ...env, PORT: own } : env;
}

/**
 * Starts the named components in this process and stops them on SIGTERM/SIGINT (graceful shutdown, events.md §4.7).
 * Exits non-zero if any fails to start, so the container restarts.
 */
export async function runComponents(
  names: readonly string[],
  registry: Readonly<Record<string, ComponentStarter>>,
  logger: Logger,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Component[]> {
  const unknown = names.filter((n) => !(n in registry));
  if (names.length === 0 || unknown.length > 0) {
    throw new Error(
      `PH_COMPONENTS must list components from: ${Object.keys(registry).join(', ')}` +
        (unknown.length ? ` (unknown: ${unknown.join(', ')})` : ''),
    );
  }
  const running: Component[] = [];
  for (const name of names) {
    running.push(await registry[name]!(componentEnv(name, env)));
    logger.info({ component: name }, 'component started');
  }
  let stopping = false;
  const shutdown = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'shutting down');
    void Promise.allSettled(running.map((c) => c.stop())).then(() => process.exit(0));
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
  return running;
}
