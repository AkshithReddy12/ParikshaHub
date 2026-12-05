import { ConfigError, loadConfig } from '@ph/platform';
import { describe, expect, it } from 'vitest';
import { paymentEnvSchema } from './start.js';

const local = {
  REDIS_URL: 'redis://localhost:6379',
  AMQP_URL: 'amqp://ph:ph@localhost:5672',
  INTERNAL_IDENTITY_SECRET: 'local-internal-identity-secret',
  GATEWAY_SIM_SECRET: 'local-payment-sim-secret',
  PAYMENT_GATEWAY_URL: 'http://sim:8090',
  PAYMENT_GATEWAY_PUBLIC_URL: 'http://localhost:8090',
};

describe('payment settings', () => {
  it('accepts the compose defaults locally', () => {
    expect(loadConfig(paymentEnvSchema, local).DEPLOYED).toBe(false);
  });

  it('refuses the public default secrets when deployed, so nobody can forge a paid callback', () => {
    for (const marker of [{ DEPLOYED: 'true' }, { NODE_ENV: 'production' }]) {
      let error: unknown;
      try {
        loadConfig(paymentEnvSchema, { ...local, ...marker });
      } catch (err) {
        error = err;
      }
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).problems).toEqual([
        'INTERNAL_IDENTITY_SECRET: must not be the local default when deployed (DEPLOYED=true)',
        'GATEWAY_SIM_SECRET: must not be the local default when deployed (DEPLOYED=true)',
      ]);
      // The secret values never appear in the message.
      expect((error as ConfigError).message).not.toContain('local-payment-sim-secret');
    }
    const deployed = loadConfig(paymentEnvSchema, {
      ...local,
      DEPLOYED: 'true',
      INTERNAL_IDENTITY_SECRET: 'a-generated-identity-secret-1234',
      GATEWAY_SIM_SECRET: 'a-generated-gateway-secret-5678',
    });
    expect(deployed.DEPLOYED).toBe(true);
  });
});
