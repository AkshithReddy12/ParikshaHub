import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Clock } from './clock.js';

export const SIGNATURE_HEADER = 'x-signature';
export const TIMESTAMP_HEADER = 'x-timestamp';

/** How far a signed request's timestamp may be from the receiver's clock. */
const TOLERANCE_MS = 5 * 60_000;

const mac = (secret: string, timestamp: string, body: string | Buffer): string =>
  createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex');

/**
 * Headers for an HMAC-signed webhook (openapi.yaml `webhookSignature`): `X-Timestamp` (Unix seconds) and
 * `X-Signature: v1=hex(HMAC-SHA256(secret, timestamp + "." + rawBody))`. Uses wall time: signatures are about
 * transport freshness, not business time.
 */
export function signWebhook(secret: string, body: string, nowMs: number): Record<string, string> {
  const timestamp = String(Math.floor(nowMs / 1000));
  return {
    [TIMESTAMP_HEADER]: timestamp,
    [SIGNATURE_HEADER]: `v1=${mac(secret, timestamp, body)}`,
  };
}

/** True when the signature matches the raw body and the timestamp is within 5 minutes of `clock`. */
export function verifyWebhook(
  secret: string,
  rawBody: Buffer | string,
  headers: Record<string, string | string[] | undefined>,
  clock: Pick<Clock, 'nowMs'>,
): boolean {
  const timestamp = headers[TIMESTAMP_HEADER];
  const signature = headers[SIGNATURE_HEADER];
  if (typeof timestamp !== 'string' || typeof signature !== 'string') return false;
  if (!/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(clock.nowMs() - Number(timestamp) * 1000) > TOLERANCE_MS) return false;
  const expected = Buffer.from(`v1=${mac(secret, timestamp, rawBody)}`);
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

const checkoutMac = (secret: string, orderId: string, amountPaise: number): string =>
  createHmac('sha256', secret).update(`checkout.${orderId}.${amountPaise}`).digest('hex');

/**
 * Binds an order's amount to the checkout link the candidate's browser carries (`?amountPaise=…&sig=…`), so the
 * gateway charges what the payment service decided, not what the URL says. Shared secret with the gateway.
 */
export function signCheckout(secret: string, orderId: string, amountPaise: number): string {
  return checkoutMac(secret, orderId, amountPaise);
}

/** True when `sig` binds exactly this order id and amount. */
export function verifyCheckout(
  secret: string,
  orderId: string,
  amountPaise: number,
  sig: string,
): boolean {
  const expected = Buffer.from(checkoutMac(secret, orderId, amountPaise));
  const given = Buffer.from(sig);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
