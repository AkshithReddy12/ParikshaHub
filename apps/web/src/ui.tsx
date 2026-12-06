import { useState, type ReactNode } from 'react';
import { describeError } from './api';
import { useAuth } from './auth';

/** The signed-in session's token (pages under RequireSession only). */
export function useToken(): string {
  const { session } = useAuth();
  if (!session) throw new Error('useToken outside a signed-in page');
  return session.token;
}

export function ErrorText({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <p className="error" role="alert">
      {describeError(error)}
    </p>
  );
}

export function Badge({
  tone,
  children,
}: {
  tone: 'ok' | 'warn' | 'bad' | 'info';
  children: ReactNode;
}) {
  return <span className={`badge ${tone}`}>{children}</span>;
}

export function Loading({ what }: { what: string }) {
  return <p className="muted">Loading {what}…</p>;
}

/**
 * A write the person starts: busy and error state, and an Idempotency-Key that stays the same across retries of one
 * change (the server records it only on success) and is renewed once that change is saved.
 */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [key, setKey] = useState(() => crypto.randomUUID());
  const run = async (write: (idempotencyKey: string) => Promise<void>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      await write(key);
      setKey(crypto.randomUUID());
      return true;
    } catch (err) {
      setError(err);
      return false;
    } finally {
      setBusy(false);
    }
  };
  /** A different change (another centre, shift or district): a new key, and no stale error. */
  const reset = () => {
    setKey(crypto.randomUUID());
    setError(null);
  };
  return { busy, error, setError, run, reset };
}
