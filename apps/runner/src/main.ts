import { createLogger, runComponents, type ComponentStarter } from '@ph/platform';

/** Every component this image can run. Each scenario PR adds its services and workers here. */
const registry: Record<string, ComponentStarter> = {
  gateway: async (env) => (await import('@ph/gateway')).start(env),
  echo: async (env) => (await import('@ph/echo')).start(env),
  application: async (env) => (await import('@ph/application')).start(env),
  payment: async (env) => (await import('@ph/payment')).start(env),
  'payment-reconciler': async (env) => (await import('@ph/payment')).startReconciler(env),
  catalog: async (env) => (await import('@ph/catalog')).start(env),
  allocation: async (env) => (await import('@ph/allocation')).start(env),
  'allocation-worker': async (env) => (await import('@ph/allocation')).startWorker(env),
  admitcard: async (env) => (await import('@ph/admitcard')).start(env),
  'card-worker': async (env) => (await import('@ph/admitcard')).startWorker(env),
  scanning: async (env) => (await import('@ph/scanning')).start(env),
  'ingest-worker': async (env) => (await import('@ph/scanning')).startWorker(env),
  evaluation: async (env) => (await import('@ph/evaluation')).start(env),
  'scoring-worker': async (env) => (await import('@ph/evaluation')).startWorker(env),
  notification: async (env) => (await import('@ph/notification')).start(env),
  'public-read': async (env) => (await import('@ph/public-read')).start(env),
  'sim-payment-gateway': async (env) => (await import('@ph/sim-payment-gateway')).start(env),
};

const logger = createLogger({ service: 'runner' });
const names = (process.env.PH_COMPONENTS ?? '')
  .split(',')
  .map((n) => n.trim())
  .filter(Boolean);

runComponents(names, registry, logger).catch((err: unknown) => {
  logger.fatal({ err }, 'failed to start');
  // Give the async logger a moment to flush, then exit so the container restarts.
  setTimeout(() => process.exit(1), 200).unref();
});
