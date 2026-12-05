import { describe, expect, it } from 'vitest';
import { ManualClock } from '../clock.js';
import { newTrace, runWithTrace } from '../trace.js';
import { createEnvelope, envelopeSchema, eventRoutingKey, majorVersion } from './envelope.js';

const event = {
  type: 'FeePaid',
  schemaVersion: '1.2',
  aggregate: { type: 'FeeObligation', id: 'fo-1', version: 3 },
  payload: { amountPaise: 50000 },
};

describe('event envelope', () => {
  it('fills id, time, producer and trace from the platform', () => {
    const clock = new ManualClock('2026-12-05T10:15:02.120Z');
    const trace = newTrace();
    const envelope = runWithTrace(trace, () => createEnvelope(event, 'payment', clock));
    expect(envelope).toMatchObject({
      type: 'FeePaid',
      schemaVersion: '1.2',
      occurredAt: '2026-12-05T10:15:02.120Z',
      producer: 'payment',
      traceId: trace.traceId,
      causationId: null,
      aggregate: { type: 'FeeObligation', id: 'fo-1', version: 3 },
      payload: { amountPaise: 50000 },
    });
    // UUIDv7: version nibble 7, and the timestamp prefix is the platform time, not wall time.
    expect(envelope.eventId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-/);
    expect(Number.parseInt(envelope.eventId.replace(/-/g, '').slice(0, 12), 16)).toBe(
      clock.nowMs(),
    );
  });

  it('gives unique ids even when the clock is frozen', () => {
    const clock = new ManualClock();
    const ids = new Set(
      Array.from({ length: 1000 }, () => createEnvelope(event, 'p', clock).eventId),
    );
    expect(ids.size).toBe(1000);
  });

  it('starts a trace when there is none', () => {
    expect(createEnvelope(event, 'payment', new ManualClock()).traceId).toMatch(/^[0-9a-f]{32}$/);
  });

  it('routes by producer, type and major version', () => {
    expect(eventRoutingKey({ producer: 'payment', type: 'FeePaid', schemaVersion: '1.2' })).toBe(
      'payment.FeePaid.v1',
    );
    expect(majorVersion('2.0')).toBe(2);
  });

  it('accepts unknown fields (consumers must ignore them) and rejects malformed envelopes', () => {
    const valid = createEnvelope(event, 'payment', new ManualClock());
    expect(envelopeSchema.safeParse({ ...valid, addedLater: true }).success).toBe(true);
    expect(envelopeSchema.safeParse({ ...valid, schemaVersion: 'v1' }).success).toBe(false);
    expect(envelopeSchema.safeParse({ ...valid, eventId: 'nope' }).success).toBe(false);
    const { aggregate: _a, ...noAggregate } = valid;
    expect(envelopeSchema.safeParse(noAggregate).success).toBe(false);
  });
});
