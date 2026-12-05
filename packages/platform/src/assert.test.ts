import { describe, expect, it } from 'vitest';
import { InvariantError, assertNever, invariant } from './assert.js';

describe('invariant', () => {
  it('passes when the condition holds', () => {
    expect(() => invariant(1 + 1 === 2, 'math broke')).not.toThrow();
  });

  it('throws an InvariantError with the message when the condition fails', () => {
    expect(() => invariant(false, 'seat count went negative')).toThrow(
      new InvariantError('seat count went negative'),
    );
  });

  it('narrows the type of the checked value', () => {
    const maybe: string | undefined = 'centre-1';
    invariant(maybe, 'centre id missing');
    expect(maybe.toUpperCase()).toBe('CENTRE-1');
  });
});

describe('assertNever', () => {
  type Shift = 'morning' | 'afternoon';

  const label = (shift: Shift): string => {
    switch (shift) {
      case 'morning':
        return 'AM';
      case 'afternoon':
        return 'PM';
      default:
        return assertNever(shift, 'Unknown shift');
    }
  };

  it('is never reached for known values', () => {
    expect(label('morning')).toBe('AM');
    expect(label('afternoon')).toBe('PM');
  });

  it('throws when an unexpected value slips through at runtime', () => {
    expect(() => label('night' as Shift)).toThrow('Unknown shift: "night"');
  });
});
