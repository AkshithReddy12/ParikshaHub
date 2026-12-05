import { pino, type DestinationStream, type Logger, type LevelWithSilent } from 'pino';
import { currentTrace } from './trace.js';

export type { Logger } from 'pino';

/**
 * Field names that hold personal or secret data. They are replaced with "[redacted]" wherever they appear at the top
 * level of a log object or up to two levels down (`{ candidate: { phone } }`, `{ req: { headers: { authorization } } }`).
 */
export const REDACTED_FIELDS = [
  'candidateName',
  'fullName',
  'fatherName',
  'motherName',
  'phone',
  'mobile',
  'email',
  'dob',
  'dateOfBirth',
  'address',
  'aadhaar',
  'idNumber',
  'photo',
  'photoUrl',
  'photoKey',
  'signature',
  'signatureUrl',
  'password',
  'passwordHash',
  'otp',
  'token',
  'accessToken',
  'refreshToken',
  'secret',
  'authorization',
  'cookie',
  'set-cookie',
] as const;

const redactPaths = REDACTED_FIELDS.flatMap((field) => {
  const key = /^[A-Za-z_$][\w$]*$/.test(field) ? field : `["${field}"]`;
  const join = (prefix: string): string =>
    key.startsWith('[') ? `${prefix}${key}` : `${prefix}.${key}`;
  return [key, join('*'), join('*.*')];
});

export interface LoggerOptions {
  /** Component name on every line, e.g. "payment" or "admitcard-worker". */
  readonly service: string;
  readonly level?: LevelWithSilent;
  /** Where lines go; stdout by default. Tests pass a stream to capture lines. */
  readonly destination?: DestinationStream;
}

/** A JSON logger that stamps every line with the service, the current `trace_id`/`span_id`, and redacts PII. */
export function createLogger(options: LoggerOptions): Logger {
  return pino(
    {
      level: options.level ?? 'info',
      base: { service: options.service },
      messageKey: 'msg',
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: { level: (label) => ({ level: label }) },
      redact: { paths: redactPaths, censor: '[redacted]' },
      mixin() {
        const trace = currentTrace();
        return trace ? { trace_id: trace.traceId, span_id: trace.spanId } : {};
      },
    },
    options.destination ?? pino.destination({ sync: false }),
  );
}
