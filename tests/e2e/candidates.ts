import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Candidates the e2e scenarios registered on this stack, newest last. Scenario 1 adds the one it pays for; later
 * scenarios sign in as them (Scenario 4 downloads that candidate's own admit card).
 */
const FILE = process.env.E2E_CANDIDATES_FILE ?? join(tmpdir(), 'parikshahub-e2e-candidates.json');

export interface Candidate {
  readonly username: string;
  readonly password: string;
  /** The session token from registration: later scenarios reuse it rather than spend a login (10 a minute). */
  readonly token: string;
}

export const registeredCandidates = (): Candidate[] =>
  existsSync(FILE) ? (JSON.parse(readFileSync(FILE, 'utf8')) as Candidate[]) : [];

export const rememberCandidate = (candidate: Candidate): void =>
  writeFileSync(FILE, JSON.stringify([...registeredCandidates(), candidate].slice(-20)));
