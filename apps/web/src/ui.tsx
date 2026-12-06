import type { ReactNode } from 'react';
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
