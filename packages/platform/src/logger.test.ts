import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { createLogger, scrub } from './logger.js';
import { newTrace, runWithTrace } from './trace.js';

function capture(bindings: Record<string, unknown> = {}) {
  const lines: Record<string, unknown>[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _enc, done) {
      for (const line of chunk.toString().split('\n').filter(Boolean)) {
        lines.push(JSON.parse(line) as Record<string, unknown>);
      }
      done();
    },
  });
  return { lines, logger: createLogger({ service: 'payment', destination }).child(bindings) };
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

  it('redacts at any depth and whatever the casing', () => {
    const { lines, logger } = capture();
    logger.info(
      { req: { body: { candidate: { phone: '9876543210', full_name: 'Asha K' } } } },
      'x',
    );
    const line = JSON.stringify(lines[0]);
    expect(line).not.toContain('9876543210');
    expect(line).not.toContain('Asha K');
  });

  it('redacts an ApplicationSubmitted event payload down to its non-personal fields', () => {
    const { lines, logger } = capture();
    const event = {
      type: 'ApplicationSubmitted',
      payload: {
        applicationId: 'app-1',
        examId: 'exam-1',
        rollNo: '2400001',
        fullName: 'Asha Kumari',
        dob: '2001-02-03',
        gender: 'F',
        guardianName: 'Ramesh Kumar',
        mobileEnc: 'enc:abcd',
        photoIdType: 'AADHAAR',
        photoIdLast4: '4321',
        photoKey: 'photos/app-1/v1',
        signatureKey: 'signatures/app-1/v1',
        districtPrefs: ['D01', 'D02', 'D03'],
      },
    };
    logger.info({ event }, 'consumed');
    const line = JSON.stringify(lines[0]);
    for (const secret of [
      'Asha',
      '2001-02-03',
      'Ramesh',
      'enc:abcd',
      '4321',
      'photos/',
      'signatures/',
    ]) {
      expect(line).not.toContain(secret);
    }
    expect(lines[0]).toMatchObject({
      event: {
        payload: {
          applicationId: 'app-1',
          rollNo: '2400001',
          districtPrefs: ['D01', 'D02', 'D03'],
        },
      },
    });
  });

  it('redacts child logger bindings', () => {
    const { lines, logger } = capture({
      candidate: { mobile: '9876543210' },
      applicationId: 'app-1',
    });
    logger.info('bound');
    logger.child({ step: 2 }).child({ phone: '9123456780' }).info('grandchild');
    expect(JSON.stringify(lines)).not.toMatch(/9876543210|9123456780/);
    expect(lines[1]).toMatchObject({ step: 2, phone: '[redacted]' });
    expect(lines[0]).toMatchObject({ applicationId: 'app-1' });
  });

  it('drops query values from failed-query errors and their database cause', () => {
    const { lines, logger } = capture();
    const cause = Object.assign(
      new Error('duplicate key value violates unique constraint "c_phone"'),
      {
        code: '23505',
        detail: 'Key (phone)=(9876543213) already exists.',
        constraint: 'c_phone',
      },
    );
    const err = new DrizzleQueryError(
      'insert into candidate (phone) values ($1)',
      ['9876543213'],
      cause,
    );
    logger.error({ err }, 'insert failed');
    const line = JSON.stringify(lines[0]);
    expect(line).not.toContain('9876543213');
    expect(lines[0]).toMatchObject({
      err: {
        type: 'Error',
        message: expect.stringContaining('insert into candidate') as unknown,
        cause: { code: '23505', constraint: 'c_phone' },
      },
    });
  });
});

describe('scrub', () => {
  it('handles cycles and leaves the input untouched', () => {
    const input: Record<string, unknown> = { id: 1, phone: '9876543210' };
    input.self = input;
    expect(scrub(input)).toEqual({ id: 1, phone: '[redacted]', self: '[circular]' });
    expect(input.phone).toBe('9876543210');
  });
});
