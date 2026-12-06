import type { Role } from '@ph/platform';
import type { GatewayConfig } from './config.js';

/** Who may call an upstream route: anyone, any logged-in user, or listed roles. */
export type Access = 'public' | 'authenticated' | readonly Role[];

export interface UpstreamRoute {
  /** Path under /api/v1, e.g. "/echo". Matches the prefix and everything below it. */
  readonly prefix: string;
  readonly upstream: string | undefined;
  readonly access: Access;
  /** A tighter per-client limit for this route (requests a minute), on top of the API-wide one. */
  readonly rateLimitPerMinute?: number;
}

/**
 * The gateway's routing table. Each scenario PR adds its service here; openapi.yaml is the contract for paths.
 * A route whose upstream URL is not configured answers 503.
 */
export function upstreamRoutes(config: GatewayConfig): UpstreamRoute[] {
  const candidate: Access = ['CANDIDATE'];
  return [
    { prefix: '/echo', upstream: config.ECHO_URL, access: 'authenticated' },
    // application: the candidate's own application, uploads and documents (invariant 10: candidate from session)
    { prefix: '/me/application', upstream: config.APPLICATION_URL, access: candidate },
    { prefix: '/me/uploads', upstream: config.APPLICATION_URL, access: candidate },
    { prefix: '/me/documents', upstream: config.APPLICATION_URL, access: candidate },
    // payment: fees and orders; the gateway callback is public and HMAC-verified by the payment service
    { prefix: '/me/fees', upstream: config.PAYMENT_URL, access: candidate },
    { prefix: '/me/orders', upstream: config.PAYMENT_URL, access: candidate },
    { prefix: '/callbacks/payment', upstream: config.PAYMENT_URL, access: 'public' },
    // catalog: exam setup (board administrators); allocation: runs and seats (controller; board admins may read,
    // and the allocation service allows writes to the controller only)
    { prefix: '/admin/catalog', upstream: config.CATALOG_URL, access: ['BOARD_ADMIN'] },
    { prefix: '/admin/centres', upstream: config.CATALOG_URL, access: ['BOARD_ADMIN'] },
    {
      prefix: '/admin/allocation',
      upstream: config.ALLOCATION_URL,
      access: ['CONTROLLER', 'BOARD_ADMIN'],
    },
    // admitcard: the candidate's own card (from the session); release and progress (controller; board admins may
    // read, and the admitcard service allows the release to the controller only)
    { prefix: '/me/admit-card', upstream: config.ADMITCARD_URL, access: candidate },
    {
      prefix: '/admin/admit-cards',
      upstream: config.ADMITCARD_URL,
      access: ['CONTROLLER', 'BOARD_ADMIN'],
    },
    // scanning: a hub's own upload sessions (the hub comes from the session)
    { prefix: '/hub/sessions', upstream: config.SCANNING_URL, access: ['HUB'] },
    // evaluation: answer keys, scoring progress, normalisation and marks (controller; board admins may read, and the
    // evaluation service allows writes to the controller only); a candidate's own marks (from the session)
    ...['/admin/answer-keys', '/admin/scoring', '/admin/normalisation', '/admin/marks'].map(
      (prefix): UpstreamRoute => ({
        prefix,
        upstream: config.EVALUATION_URL,
        access: ['CONTROLLER', 'BOARD_ADMIN'],
      }),
    ),
    { prefix: '/me/marks', upstream: config.EVALUATION_URL, access: candidate },
    // notification: a candidate's notifications (support and checks) and operator alerts, for the controller and
    // board admins
    ...['/admin/notifications', '/admin/alerts'].map((prefix): UpstreamRoute => ({
      prefix,
      upstream: config.NOTIFICATION_URL,
      access: ['CONTROLLER', 'BOARD_ADMIN'],
    })),
    // public-read: the admit-card QR check, for anyone (no photo, DOB or ID details; D-07), rate-limited per client
    {
      prefix: '/public/qr',
      upstream: config.PUBLIC_READ_URL,
      access: 'public',
      rateLimitPerMinute: config.PUBLIC_CHECK_RATE_LIMIT_PER_MINUTE,
    },
  ];
}

export function allows(access: Access, role: Role | undefined): boolean {
  if (access === 'public') return true;
  if (role === undefined) return false;
  return access === 'authenticated' || access.includes(role);
}
