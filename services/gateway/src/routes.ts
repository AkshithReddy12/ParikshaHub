import type { Role } from '@ph/platform';
import type { GatewayConfig } from './config.js';

/** Who may call an upstream route: anyone, any logged-in user, or listed roles. */
export type Access = 'public' | 'authenticated' | readonly Role[];

export interface UpstreamRoute {
  /** Path under /api/v1, e.g. "/echo". Matches the prefix and everything below it. */
  readonly prefix: string;
  readonly upstream: string | undefined;
  readonly access: Access;
}

/**
 * The gateway's routing table. Each scenario PR adds its service here; openapi.yaml is the contract for paths.
 * A route whose upstream URL is not configured answers 503.
 */
export function upstreamRoutes(config: GatewayConfig): UpstreamRoute[] {
  return [{ prefix: '/echo', upstream: config.ECHO_URL, access: 'authenticated' }];
}

export function allows(access: Access, role: Role | undefined): boolean {
  if (access === 'public') return true;
  if (role === undefined) return false;
  return access === 'authenticated' || access.includes(role);
}
