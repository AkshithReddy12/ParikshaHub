import { describe, expect, it } from 'vitest';
import {
  childSpan,
  continueTrace,
  currentTrace,
  formatTraceparent,
  newTrace,
  parseTraceparent,
  runWithTrace,
} from './trace.js';

const VALID = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

describe('traceparent', () => {
  it('parses a valid header and formats it back unchanged', () => {
    const ctx = parseTraceparent(VALID);
    expect(ctx).toEqual({
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      flags: 1,
    });
    expect(formatTraceparent(ctx!)).toBe(VALID);
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['garbage', 'not-a-trace'],
    ['wrong version', VALID.replace(/^00/, 'ff')],
    ['short trace id', '00-4bf92f35-00f067aa0ba902b7-01'],
    ['all-zero trace id', `00-${'0'.repeat(32)}-00f067aa0ba902b7-01`],
    ['all-zero span id', `00-4bf92f3577b34da6a3ce929d0e0e4736-${'0'.repeat(16)}-01`],
  ])('rejects a %s header', (_label, header) => {
    expect(parseTraceparent(header)).toBeUndefined();
  });

  it('continues an incoming trace with a new span', () => {
    const ctx = continueTrace(VALID);
    expect(ctx.traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    expect(ctx.spanId).not.toBe('00f067aa0ba902b7');
    expect(ctx.spanId).toMatch(/^[0-9a-f]{16}$/);
  });

  it('starts a new trace when the incoming header is invalid', () => {
    const ctx = continueTrace('junk');
    expect(ctx.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(parseTraceparent(formatTraceparent(ctx))).toEqual(ctx);
  });

  it('keeps the trace id across child spans', () => {
    const root = newTrace();
    expect(childSpan(root).traceId).toBe(root.traceId);
  });
});

describe('runWithTrace', () => {
  it('makes the trace current inside the callback, across awaits, and not outside', async () => {
    const ctx = newTrace();
    expect(currentTrace()).toBeUndefined();
    await runWithTrace(ctx, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      expect(currentTrace()).toEqual(ctx);
    });
    expect(currentTrace()).toBeUndefined();
  });

  it('keeps concurrent traces apart', async () => {
    const a = newTrace();
    const b = newTrace();
    const seen = await Promise.all([
      runWithTrace(a, async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return currentTrace()?.traceId;
      }),
      runWithTrace(b, () => Promise.resolve(currentTrace()?.traceId)),
    ]);
    expect(seen).toEqual([a.traceId, b.traceId]);
  });
});
