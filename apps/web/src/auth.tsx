import {
  createContext,
  use,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { api, setSessionEndedHandler } from './api';
import { isRole } from './roles';
import { readSession, type Session } from './session';

export type { Session } from './session';

interface Issued {
  token: string;
  role: string;
  expiresAt: string;
}

interface Auth {
  readonly session: Session | null;
  readonly login: (username: string, password: string) => Promise<Session>;
  readonly register: (username: string, password: string) => Promise<Session>;
  readonly logout: () => Promise<void>;
}

/** Per tab: closing the tab ends the session here (the gateway's own expiry still applies). */
const KEY = 'ph.session';

const AuthContext = createContext<Auth | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(() =>
    readSession(sessionStorage.getItem(KEY), Date.now()),
  );

  const keep = useCallback((next: Session | null) => {
    if (next) sessionStorage.setItem(KEY, JSON.stringify(next));
    else sessionStorage.removeItem(KEY);
    setSession(next);
  }, []);

  useEffect(() => {
    setSessionEndedHandler(() => keep(null));
    return () => setSessionEndedHandler(undefined);
  }, [keep]);

  const start = useCallback(
    async (path: string, username: string, password: string) => {
      const issued = await api<Issued>(path, { body: { username, password } });
      if (!isRole(issued.role)) throw new Error(`Unknown role ${issued.role}`);
      const next: Session = { ...issued, role: issued.role, username };
      keep(next);
      return next;
    },
    [keep],
  );

  const value = useMemo<Auth>(
    () => ({
      session,
      login: (u, p) => start('/auth/login', u, p),
      register: (u, p) => start('/auth/register', u, p),
      logout: async () => {
        const token = session?.token;
        keep(null);
        if (token) await api('/auth/logout', { method: 'POST', token }).catch(() => undefined);
      },
    }),
    [session, start, keep],
  );

  return <AuthContext value={value}>{children}</AuthContext>;
}

export function useAuth(): Auth {
  const auth = use(AuthContext);
  if (!auth) throw new Error('useAuth outside AuthProvider');
  return auth;
}
