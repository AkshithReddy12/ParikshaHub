import * as platform from '@ph/platform';
import { createTestDatabase } from '@ph/platform/testing';
import { describe, expect, it } from 'vitest';

// Imports by package name, as services will. Vitest resolves these to src/ (the "@ph/source" condition),
// so this runs the current code even when dist/ is missing or stale.
describe('@ph/platform public API', () => {
  it.each([
    'loadConfig',
    'baseEnvSchema',
    'loadServiceDbEnv',
    'createLogger',
    'continueTrace',
    'runWithTrace',
    'RedisClock',
    'ManualClock',
    'HealthRegistry',
    'startHealthServer',
    'createDatabase',
    'runMigrations',
    'invariant',
  ])('exports %s', (name) => {
    expect(platform).toHaveProperty(name);
  });

  it('keeps the test database helper on its own entry point', () => {
    expect(typeof createTestDatabase).toBe('function');
    expect(platform).not.toHaveProperty('createTestDatabase');
  });
});
