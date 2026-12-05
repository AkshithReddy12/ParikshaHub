/** Thrown when an internal invariant is broken: a bug, never a user error. */
export class InvariantError extends Error {
  override readonly name = 'InvariantError';
}

/** Narrows `condition` to truthy, or throws an InvariantError with `message`. */
export function invariant(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new InvariantError(message);
  }
}

/** Marks a branch the type checker proves unreachable, such as the default of an exhaustive switch. */
export function assertNever(value: never, message = 'Unexpected value'): never {
  throw new InvariantError(`${message}: ${JSON.stringify(value)}`);
}
