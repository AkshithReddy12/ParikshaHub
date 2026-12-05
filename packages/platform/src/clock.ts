import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { z } from 'zod';

/** Platform time. Every deadline, window, publish gate and retry timer reads this, never `Date.now()` (ADR-006). */
export interface Clock {
  now(): Date;
  nowMs(): number;
}

export type ClockMode = 'real' | 'offset' | 'frozen';

/** What is stored: `offsetMs` applies in offset mode, `frozenAtMs` in frozen mode. */
export interface ClockState {
  readonly mode: ClockMode;
  readonly offsetMs: number;
  readonly frozenAtMs: number;
}

export const REAL_CLOCK: ClockState = { mode: 'real', offsetMs: 0, frozenAtMs: 0 };

/** A change request, as accepted by `PUT /test/clock`. */
export const clockChangeSchema = z
  .object({
    mode: z.enum(['real', 'offset', 'frozen']),
    /** Jump to this instant (offset or frozen). */
    at: z.iso.datetime({ offset: true }).optional(),
    /** Move forward (or back, if negative) by this much from the current platform time (offset or frozen). */
    advanceMs: z.number().int().optional(),
  })
  .refine((c) => !(c.at !== undefined && c.advanceMs !== undefined), {
    message: 'give at or advanceMs, not both',
  })
  .refine((c) => c.mode !== 'real' || (c.at === undefined && c.advanceMs === undefined), {
    message: 'real mode takes no at or advanceMs',
  });

export type ClockChange = z.infer<typeof clockChangeSchema>;

/** Platform time for `state` when the wall clock reads `wallMs`. */
export function platformNowMs(state: ClockState, wallMs: number): number {
  switch (state.mode) {
    case 'real':
      return wallMs;
    case 'offset':
      return wallMs + state.offsetMs;
    case 'frozen':
      return state.frozenAtMs;
  }
}

/** The state after applying `change` at wall time `wallMs`. Platform time never jumps unless asked to. */
export function applyClockChange(
  state: ClockState,
  change: ClockChange,
  wallMs: number,
): ClockState {
  const current = platformNowMs(state, wallMs);
  const target =
    change.at !== undefined ? Date.parse(change.at) : current + (change.advanceMs ?? 0);
  switch (change.mode) {
    case 'real':
      return REAL_CLOCK;
    case 'offset':
      return { mode: 'offset', offsetMs: target - wallMs, frozenAtMs: 0 };
    case 'frozen':
      return { mode: 'frozen', offsetMs: 0, frozenAtMs: target };
  }
}

/** The shape served by `GET /test/clock`. */
export function describeClock(state: ClockState, wallMs: number) {
  const now = platformNowMs(state, wallMs);
  return { now: new Date(now).toISOString(), mode: state.mode, offsetMs: now - wallMs };
}

/**
 * Wall-clock time, for things that must not move with the platform clock: session expiry, signature freshness and
 * rate-limit windows are security controls, not business deadlines.
 */
export const systemClock: Clock = {
  now: () => new Date(),
  nowMs: () => Date.now(),
};

/** A clock for unit tests: starts frozen at `start` and moves only when told. */
export class ManualClock implements Clock {
  #ms: number;
  constructor(start: Date | string | number = '2026-01-01T00:00:00.000Z') {
    this.#ms = new Date(start).getTime();
  }
  now(): Date {
    return new Date(this.#ms);
  }
  nowMs(): number {
    return this.#ms;
  }
  set(at: Date | string | number): void {
    this.#ms = new Date(at).getTime();
  }
  advance(ms: number): void {
    this.#ms += ms;
  }
}

/** The Redis hash holding the clock; change notifications go to `${key}:changed`. */
export const CLOCK_KEY = 'ph:clock';

function parseState(hash: Record<string, string>): ClockState {
  const mode = hash.mode;
  if (mode !== 'offset' && mode !== 'frozen') return REAL_CLOCK;
  return {
    mode,
    offsetMs: Number(hash.offsetMs ?? 0) || 0,
    frozenAtMs: Number(hash.frozenAtMs ?? 0) || 0,
  };
}

export interface RedisClockOptions {
  /** Connection for reads and writes. */
  readonly redis: Redis;
  /** A separate connection for pub/sub (a subscribed connection cannot run other commands). */
  readonly subscriber: Redis;
  /** Safety-net re-read interval in case a change notification is missed. Default 5 s. */
  readonly refreshIntervalMs?: number;
  /** Redis key; only tests change it, so they never move the shared clock. Default `ph:clock`. */
  readonly key?: string;
  /**
   * Whether a stored offset or frozen state is honoured and `change()` is allowed. Pass `TEST_CONTROL_ENABLED`: with
   * it off, the clock is always real time, so a leftover test setting in Redis can never move production time.
   */
  readonly allowOverride: boolean;
  /** Warned when a stored override is ignored. */
  readonly logger?: Logger;
  readonly wallClock?: () => number;
}

/** Thrown by `change()` when the test-control API is disabled. */
export class ClockOverrideDisabledError extends Error {
  override readonly name = 'ClockOverrideDisabledError';
  constructor() {
    super('The platform clock cannot be changed: TEST_CONTROL_ENABLED is false');
  }
}

/**
 * The shared platform clock: a Redis hash read once, cached, and refreshed when any process changes it (pub/sub) or
 * every few seconds as a fallback. `now()` is synchronous and never waits on Redis, so the clock cannot be "down".
 */
export class RedisClock implements Clock {
  #state: ClockState = REAL_CLOCK;
  readonly #redis: Redis;
  readonly #subscriber: Redis;
  readonly #wall: () => number;
  readonly #refreshIntervalMs: number;
  readonly #key: string;
  readonly #channel: string;
  readonly #allowOverride: boolean;
  readonly #logger: Logger | undefined;
  #warnedIgnored = false;
  #timer: NodeJS.Timeout | undefined;
  readonly #onMessage = (channel: string): void => {
    if (channel === this.#channel) void this.refresh().catch(() => undefined);
  };

  private constructor(options: RedisClockOptions) {
    this.#redis = options.redis;
    this.#subscriber = options.subscriber;
    this.#wall = options.wallClock ?? Date.now;
    this.#refreshIntervalMs = options.refreshIntervalMs ?? 5000;
    this.#key = options.key ?? CLOCK_KEY;
    this.#channel = `${this.#key}:changed`;
    this.#allowOverride = options.allowOverride;
    this.#logger = options.logger;
  }

  /** Loads the current state and starts listening for changes. */
  static async start(options: RedisClockOptions): Promise<RedisClock> {
    const clock = new RedisClock(options);
    clock.#subscriber.on('message', clock.#onMessage);
    await clock.#subscriber.subscribe(clock.#channel);
    await clock.refresh();
    clock.#timer = setInterval(
      () => void clock.refresh().catch(() => undefined),
      clock.#refreshIntervalMs,
    );
    clock.#timer.unref();
    return clock;
  }

  now(): Date {
    return new Date(this.nowMs());
  }

  nowMs(): number {
    return platformNowMs(this.#state, this.#wall());
  }

  state(): ClockState {
    return this.#state;
  }

  describe() {
    return describeClock(this.#state, this.#wall());
  }

  /** Re-reads the stored state. */
  async refresh(): Promise<void> {
    const stored = parseState(await this.#redis.hgetall(this.#key));
    if (this.#allowOverride) {
      this.#state = stored;
      return;
    }
    this.#state = REAL_CLOCK;
    if (stored.mode !== 'real' && !this.#warnedIgnored) {
      this.#warnedIgnored = true;
      this.#logger?.warn(
        { key: this.#key, storedMode: stored.mode },
        'ignoring stored platform clock override because TEST_CONTROL_ENABLED is false',
      );
    }
  }

  /** Changes the platform clock for every process. Only the test-control API calls this. */
  async change(change: ClockChange): Promise<ClockState> {
    if (!this.#allowOverride) throw new ClockOverrideDisabledError();
    await this.refresh(); // advance from what is stored, not from a possibly stale cache
    const next = applyClockChange(this.#state, clockChangeSchema.parse(change), this.#wall());
    await this.#redis
      .multi()
      .del(this.#key)
      .hset(this.#key, {
        mode: next.mode,
        offsetMs: String(next.offsetMs),
        frozenAtMs: String(next.frozenAtMs),
      })
      .publish(this.#channel, next.mode)
      .exec();
    this.#state = next;
    return next;
  }

  async stop(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    this.#subscriber.off('message', this.#onMessage);
    await this.#subscriber.unsubscribe(this.#channel);
  }
}
