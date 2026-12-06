import { isRole, type Role } from './roles';

/** A signed-in session: the gateway's opaque token, its role and when it ends. */
export interface Session {
  readonly token: string;
  readonly role: Role;
  readonly username: string;
  readonly expiresAt: string;
}

/** A stored session, if it is well formed and not past its expiry. */
export function readSession(raw: string | null, nowMs: number): Session | null {
  if (!raw) return null;
  try {
    const s = JSON.parse(raw) as Partial<Session>;
    if (typeof s.token !== 'string' || !isRole(s.role) || typeof s.expiresAt !== 'string') {
      return null;
    }
    if (!(Date.parse(s.expiresAt) > nowMs)) return null;
    return {
      token: s.token,
      role: s.role,
      username: typeof s.username === 'string' ? s.username : '',
      expiresAt: s.expiresAt,
    };
  } catch {
    return null;
  }
}
