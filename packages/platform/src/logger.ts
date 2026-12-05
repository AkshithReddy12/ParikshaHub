import { pino, type DestinationStream, type Logger, type LevelWithSilent } from 'pino';
import { currentTrace } from './trace.js';

export type { Logger } from 'pino';

export const REDACTED = '[redacted]';

/**
 * Field names that hold personal or secret data, taken from docs/events.md and docs/data-model.md. Matching ignores
 * case, `_` and `-`, so `fullName`, `full_name` and `FULL-NAME` are all caught, at any depth.
 */
export const REDACTED_FIELDS = [
  // Identity (ApplicationSubmitted, application, admitcard and results tables)
  'name',
  'fullName',
  'candidateName',
  'displayName',
  'guardianName',
  'fatherName',
  'motherName',
  'dob',
  'dateOfBirth',
  'dobHash',
  'mobile',
  'mobileEnc',
  'mobileHash',
  'phone',
  'email',
  'address',
  'aadhaar',
  'photoIdEnc',
  'photoIdLast4',
  'photo',
  'photoUrl',
  'photoKey',
  'signature',
  'signatureKey',
  'signatureUrl',
  'printable',
  // Credentials and secrets
  'password',
  'passwordHash',
  'otp',
  'token',
  'accessToken',
  'refreshToken',
  'qrToken',
  'secret',
  'apiKey',
  'authorization',
  'cookie',
  'setCookie',
] as const;

const normalise = (key: string): string => key.toLowerCase().replace(/[_-]/g, '');
const SENSITIVE = new Set(REDACTED_FIELDS.map(normalise));
const MAX_DEPTH = 10;

/** Returns a copy of `value` with every sensitive field replaced, at any depth. Never mutates the input. */
export function scrub(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Error) return serializeError(value);
  if (value instanceof Date || Buffer.isBuffer(value)) return value;
  if (depth >= MAX_DEPTH) return '[too deep]';
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => scrub(item, depth + 1, seen));
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) {
    out[key] = SENSITIVE.has(normalise(key)) ? REDACTED : scrub(inner, depth + 1, seen);
  }
  return out;
}

/** Error properties that carry query values (Drizzle `params`, pg `detail` such as "Key (phone)=(98…) exists"). */
const UNSAFE_ERROR_PROPS = new Set(['params', 'parameters', 'detail', 'where', 'internalQuery']);

/** Drizzle appends "params: <values>" to its message (and so to the stack); cut it off there. */
const stripParams = (text: string): string => {
  const at = text.indexOf('\nparams:');
  return at === -1 ? text : `${text.slice(0, at)}\nparams: ${REDACTED}`;
};

/** A one-line, PII-safe description of an error, for message headers such as `x-error`. */
export function safeErrorMessage(err: unknown, maxLength = 500): string {
  const text =
    err instanceof Error ? `${err.name}: ${stripParams(err.message)}` : 'Non-error value thrown';
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

/** Serialises an error for logging without the values that were bound into a failed query. */
export function serializeError(err: unknown, depth = 0): unknown {
  if (!(err instanceof Error)) return scrub(err, depth);
  const out: Record<string, unknown> = {
    type: err.name,
    message: stripParams(err.message),
  };
  if (err.stack) out.stack = stripParams(err.stack);
  for (const [key, value] of Object.entries(err)) {
    if (key === 'cause' || key === 'message' || key === 'stack' || key === 'name') continue;
    if (UNSAFE_ERROR_PROPS.has(key)) continue;
    out[key] = SENSITIVE.has(normalise(key)) ? REDACTED : scrub(value, depth + 1);
  }
  if (err.cause !== undefined && depth < 5) out.cause = serializeError(err.cause, depth + 1);
  return out;
}

export interface LoggerOptions {
  /** Component name on every line, e.g. "payment" or "admitcard-worker". */
  readonly service: string;
  readonly level?: LevelWithSilent;
  /** Where lines go; stdout by default. Tests pass a stream to capture lines. */
  readonly destination?: DestinationStream;
}

/** A JSON logger that stamps every line with the service and the current `trace_id`/`span_id`, and scrubs PII. */
export function createLogger(options: LoggerOptions): Logger {
  const logger = pino(
    {
      level: options.level ?? 'info',
      base: { service: options.service },
      messageKey: 'msg',
      timestamp: pino.stdTimeFunctions.isoTime,
      serializers: { err: serializeError, error: serializeError },
      formatters: {
        level: (label) => ({ level: label }),
        bindings: (bindings) => scrub(bindings) as Record<string, unknown>,
        log: (object) => scrub(object) as Record<string, unknown>,
      },
      mixin() {
        const trace = currentTrace();
        return trace ? { trace_id: trace.traceId, span_id: trace.spanId } : {};
      },
    },
    options.destination ?? pino.destination({ sync: false }),
  );
  // pino applies formatters.bindings to the root only, so scrub child bindings here. Children inherit this method.
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called below with the right `this`
  const pinoChild = logger.child;
  logger.child = function scrubbedChild(this: Logger, bindings, childOptions) {
    return pinoChild.call(this, scrub(bindings) as typeof bindings, childOptions);
  } as Logger['child'];
  return logger;
}
