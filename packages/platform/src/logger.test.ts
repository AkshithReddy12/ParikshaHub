import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from './logger.js';
import { newTrace, runWithTrace } from './trace.js';

function capture() {
  const lines: Record<string, unknown>[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _enc, done) {
      for (const line of chunk.toString().split('\n').filter(Boolean)) {
        lines.push(JSON.parse(line) as Record<string, unknown>);
      }
      done();
    },
  });
  return { lines, logger: createLogger({ service: 'payment', destination }) };
}

describe('createLogger', () => {
  it('writes JSON lines with service, level, time and message', () => {
    const { lines, logger } = capture();
    logger.info({ applicationId: 'app-1' }, 'payment captured');
    expect(lines[0]).toMatchObject({
      service: 'payment',
      level: 'info',
      msg: 'payment captured',
      applicationId: 'app-1',
    });
    expect(lines[0]?.time).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('stamps the current trace on every line, and nothing outside a trace', () => {
    const { lines, logger } = capture();
    const trace = newTrace();
    runWithTrace(trace, () => logger.info('inside'));
    logger.info('outside');
    expect(lines[0]).toMatchObject({ trace_id: trace.traceId, span_id: trace.spanId });
    expect(lines[1]).not.toHaveProperty('trace_id');
  });

  it('redacts personal data at the top level and nested up to two levels', () => {
    const { lines, logger } = capture();
    logger.info(
      {
        phone: '9876543210',
        candidate: { dob: '2001-02-03', photoUrl: 's3://ph-application/photos/1', id: 'c-1' },
        req: { headers: { authorization: 'Bearer abc', 'set-cookie': 'sid=1' } },
      },
      'registered',
    );
    const line = JSON.stringify(lines[0]);
    for (const secret of ['9876543210', '2001-02-03', 'photos/1', 'Bearer abc', 'sid=1']) {
      expect(line).not.toContain(secret);
    }
    expect(lines[0]).toMatchObject({
      phone: '[redacted]',
      candidate: { dob: '[redacted]', photoUrl: '[redacted]', id: 'c-1' },
    });
  });
});
