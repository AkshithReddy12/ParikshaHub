import { describe, expect, it } from 'vitest';
import { ManualClock } from './clock.js';
import {
  IDENTITY_HEADER,
  IDENTITY_SIGNATURE_HEADER,
  signIdentity,
  verifyIdentity,
} from './identity.js';

const SECRET = 'test-secret';
const who = { userId: '0193a6f0-7c1e-7b52-9d1e-2f0c4b8e1a11', role: 'BOARD_ADMIN' as const };

describe('internal identity headers', () => {
  it('round-trips a signed identity', () => {
    const clock = new ManualClock();
    const headers = signIdentity(who, SECRET, clock);
    expect(verifyIdentity(headers, SECRET, clock)).toEqual({ ...who, iat: clock.nowMs() });
  });

  it('rejects a wrong secret, a tampered payload and missing headers', () => {
    const clock = new ManualClock();
    const headers = signIdentity(who, SECRET, clock);
    expect(verifyIdentity(headers, 'other-secret', clock)).toBeUndefined();
    const forged = Buffer.from(
      JSON.stringify({ ...who, role: 'CANDIDATE', iat: clock.nowMs() }),
    ).toString('base64url');
    expect(
      verifyIdentity({ ...headers, [IDENTITY_HEADER]: forged }, SECRET, clock),
    ).toBeUndefined();
    expect(
      verifyIdentity({ [IDENTITY_HEADER]: headers[IDENTITY_HEADER] }, SECRET, clock),
    ).toBeUndefined();
    expect(verifyIdentity({}, SECRET, clock)).toBeUndefined();
    expect(
      verifyIdentity({ ...headers, [IDENTITY_SIGNATURE_HEADER]: 'short' }, SECRET, clock),
    ).toBeUndefined();
  });

  it('refuses a replayed header after a minute', () => {
    const clock = new ManualClock();
    const headers = signIdentity(who, SECRET, clock);
    clock.advance(61_000);
    expect(verifyIdentity(headers, SECRET, clock)).toBeUndefined();
  });
});
