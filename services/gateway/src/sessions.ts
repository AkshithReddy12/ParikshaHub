import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Clock, Identity } from '@ph/platform';
import bcrypt from 'bcryptjs';
import { and, eq, gt } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { appUser, session, type tables } from './schema.js';

export type GatewayDb = NodePgDatabase<typeof tables>;

const hashToken = (token: string): Buffer => createHash('sha256').update(token).digest();

// Compared against when the username does not exist, so a miss takes as long as a wrong password.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);

export interface IssuedSession {
  readonly token: string;
  readonly role: Identity['role'];
  readonly expiresAt: Date;
}

export class Sessions {
  constructor(
    private readonly db: GatewayDb,
    /** Wall clock: session expiry is a security control and must not move with the platform clock. */
    private readonly clock: Clock,
    private readonly ttlMs: number,
  ) {}

  /**
   * Creates a candidate login with a new candidate id and opens a session. Returns undefined when the username is
   * taken. The username is the natural idempotency key: a retry after success gets a conflict, then logs in.
   */
  async register(username: string, password: string): Promise<IssuedSession | undefined> {
    const passwordHash = await bcrypt.hash(password, 10);
    const created = await this.db
      .insert(appUser)
      .values({
        id: randomUUID(),
        username,
        passwordHash,
        role: 'CANDIDATE',
        candidateId: randomUUID(),
      })
      .onConflictDoNothing({ target: appUser.username })
      .returning({ id: appUser.id });
    if (created.length === 0) return undefined;
    return this.#open(created[0]!.id, 'CANDIDATE');
  }

  /** Checks the password and opens a session, or returns undefined (same answer for unknown user or bad password). */
  async login(username: string, password: string): Promise<IssuedSession | undefined> {
    const [user] = await this.db.select().from(appUser).where(eq(appUser.username, username));
    const ok = await bcrypt.compare(password, user?.passwordHash ?? DUMMY_HASH);
    if (!user || !ok || user.disabled) return undefined;
    return this.#open(user.id, user.role);
  }

  async #open(userId: string, role: Identity['role']): Promise<IssuedSession> {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(this.clock.nowMs() + this.ttlMs);
    await this.db
      .insert(session)
      .values({ id: randomUUID(), tokenHash: hashToken(token), userId, expiresAt });
    return { token, role, expiresAt };
  }

  /** The identity behind a bearer token, if the session exists, has not expired and the user is enabled. */
  async identify(token: string): Promise<Omit<Identity, 'iat'> | undefined> {
    const [row] = await this.db
      .select({ user: appUser })
      .from(session)
      .innerJoin(appUser, eq(session.userId, appUser.id))
      .where(and(eq(session.tokenHash, hashToken(token)), gt(session.expiresAt, this.clock.now())));
    if (!row || row.user.disabled) return undefined;
    const u = row.user;
    return {
      userId: u.id,
      role: u.role,
      ...(u.candidateId ? { candidateId: u.candidateId } : {}),
      ...(u.departmentId ? { departmentId: u.departmentId } : {}),
      ...(u.hubId ? { hubId: u.hubId } : {}),
      ...(u.centreShiftId ? { centreShiftId: u.centreShiftId } : {}),
    };
  }

  async logout(token: string): Promise<void> {
    await this.db.delete(session).where(eq(session.tokenHash, hashToken(token)));
  }
}
