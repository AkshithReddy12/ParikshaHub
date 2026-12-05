import { randomUUID } from 'node:crypto';
import { ROLES, type Role } from '@ph/platform';
import bcrypt from 'bcryptjs';
import { appUser } from './schema.js';
import type { GatewayDb } from './sessions.js';

/** Username for each role's demo login, e.g. `demo.board_admin`. */
export const demoUsername = (role: Role): string => `demo.${role.toLowerCase()}`;

const SCOPES: Partial<Record<Role, Record<string, string>>> = {
  DEPARTMENT: { departmentId: 'DEPT-PWD' },
  HUB: { hubId: 'HUB-01' },
  INVIGILATOR: { centreShiftId: 'C001-S1' },
};

/**
 * Creates one login per role (local and demo deployments only). Idempotent; an existing demo login gets the given
 * password, so changing DEMO_PASSWORD and restarting rotates it.
 */
export async function seedDemoUsers(db: GatewayDb, password: string): Promise<void> {
  const passwordHash = await bcrypt.hash(password, 10);
  for (const role of ROLES) {
    await db
      .insert(appUser)
      .values({
        id: randomUUID(),
        username: demoUsername(role),
        passwordHash,
        role,
        candidateId: role === 'CANDIDATE' ? randomUUID() : null,
        ...SCOPES[role],
      })
      .onConflictDoUpdate({ target: appUser.username, set: { passwordHash } });
  }
}
