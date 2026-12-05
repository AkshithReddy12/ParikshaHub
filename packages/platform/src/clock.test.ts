import { describe, expect, it } from 'vitest';
import {
  ManualClock,
  REAL_CLOCK,
  applyClockChange,
  clockChangeSchema,
  describeClock,
  platformNowMs,
  type ClockState,
} from './clock.js';

const WALL = Date.parse('2026-12-05T10:00:00.000Z');
const HOUR = 3_600_000;

describe('platformNowMs', () => {
  it('follows the wall clock in real mode', () => {
    expect(platformNowMs(REAL_CLOCK, WALL)).toBe(WALL);
  });

  it('adds the offset in offset mode, so time keeps moving', () => {
    const state: ClockState = { mode: 'offset', offsetMs: HOUR, frozenAtMs: 0 };
    expect(platformNowMs(state, WALL)).toBe(WALL + HOUR);
    expect(platformNowMs(state, WALL + 1000)).toBe(WALL + HOUR + 1000);
  });

  it('stands still in frozen mode', () => {
    const state: ClockState = { mode: 'frozen', offsetMs: 0, frozenAtMs: WALL - HOUR };
    expect(platformNowMs(state, WALL)).toBe(WALL - HOUR);
    expect(platformNowMs(state, WALL + 5000)).toBe(WALL - HOUR);
  });
});

describe('applyClockChange', () => {
  it('jumps to an instant in offset mode and keeps running from there', () => {
    const next = applyClockChange(REAL_CLOCK, { mode: 'offset', at: '2026-12-06T00:00:00Z' }, WALL);
    expect(platformNowMs(next, WALL)).toBe(Date.parse('2026-12-06T00:00:00Z'));
    expect(platformNowMs(next, WALL + 1000)).toBe(Date.parse('2026-12-06T00:00:01Z'));
  });

  it('freezes at the current platform time when no instant is given', () => {
    const offset: ClockState = { mode: 'offset', offsetMs: HOUR, frozenAtMs: 0 };
    const next = applyClockChange(offset, { mode: 'frozen' }, WALL);
    expect(next).toEqual({ mode: 'frozen', offsetMs: 0, frozenAtMs: WALL + HOUR });
  });

  it('advances a frozen clock by exactly advanceMs', () => {
    const frozen: ClockState = { mode: 'frozen', offsetMs: 0, frozenAtMs: WALL };
    const next = applyClockChange(frozen, { mode: 'frozen', advanceMs: 61 * 60_000 }, WALL + 999);
    expect(platformNowMs(next, WALL + 5000)).toBe(WALL + 61 * 60_000);
  });

  it('advances an offset clock on top of its current offset', () => {
    const offset: ClockState = { mode: 'offset', offsetMs: HOUR, frozenAtMs: 0 };
    const next = applyClockChange(offset, { mode: 'offset', advanceMs: HOUR }, WALL);
    expect(platformNowMs(next, WALL)).toBe(WALL + 2 * HOUR);
  });

  it('returns to real time on reset', () => {
    const frozen: ClockState = { mode: 'frozen', offsetMs: 0, frozenAtMs: 1 };
    expect(applyClockChange(frozen, { mode: 'real' }, WALL)).toEqual(REAL_CLOCK);
  });

  it('describes the clock in the API shape', () => {
    const offset: ClockState = { mode: 'offset', offsetMs: HOUR, frozenAtMs: 0 };
    expect(describeClock(offset, WALL)).toEqual({
      now: '2026-12-05T11:00:00.000Z',
      mode: 'offset',
      offsetMs: HOUR,
    });
  });
});

describe('clockChangeSchema', () => {
  it.each([
    [{ mode: 'real', advanceMs: 5 }, 'real mode with advanceMs'],
    [{ mode: 'frozen', at: '2026-12-05T10:00:00Z', advanceMs: 5 }, 'both at and advanceMs'],
    [{ mode: 'offset', at: 'tomorrow' }, 'a non-ISO instant'],
    [{ mode: 'sideways' }, 'an unknown mode'],
  ])('rejects %j (%s)', (input, _reason) => {
    expect(clockChangeSchema.safeParse(input).success).toBe(false);
  });
});

describe('ManualClock', () => {
  it('moves only when told', () => {
    const clock = new ManualClock('2026-12-05T10:00:00Z');
    expect(clock.now().toISOString()).toBe('2026-12-05T10:00:00.000Z');
    clock.advance(HOUR);
    expect(clock.nowMs()).toBe(WALL + HOUR);
    clock.set(WALL);
    expect(clock.nowMs()).toBe(WALL);
  });
});
