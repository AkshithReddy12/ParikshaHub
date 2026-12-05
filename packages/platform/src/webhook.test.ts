import { describe, expect, it } from 'vitest';
import { FieldCipher, mask } from './fieldcrypto.js';
import { signCheckout, signWebhook, verifyCheckout, verifyWebhook } from './webhook.js';

const NOW = Date.UTC(2026, 11, 5, 10, 0, 0);
const at = (ms: number) => ({ nowMs: () => ms });

describe('webhook signatures', () => {
  const body = JSON.stringify({ gatewayEventId: 'e-1', status: 'SUCCESS' });

  it('accepts a signature over the raw body, within five minutes', () => {
    const headers = signWebhook('secret', body, NOW);
    expect(headers['x-signature']).toMatch(/^v1=[0-9a-f]{64}$/);
    expect(verifyWebhook('secret', body, headers, at(NOW + 4 * 60_000))).toBe(true);
    expect(verifyWebhook('secret', Buffer.from(body), headers, at(NOW))).toBe(true);
  });

  it('refuses another secret, a changed body, a stale timestamp or missing headers', () => {
    const headers = signWebhook('secret', body, NOW);
    expect(verifyWebhook('other', body, headers, at(NOW))).toBe(false);
    expect(verifyWebhook('secret', body.replace('SUCCESS', 'FAILED'), headers, at(NOW))).toBe(
      false,
    );
    expect(verifyWebhook('secret', body, headers, at(NOW + 6 * 60_000))).toBe(false);
    expect(verifyWebhook('secret', body, {}, at(NOW))).toBe(false);
    expect(verifyWebhook('secret', body, { ...headers, 'x-signature': 'v1=00' }, at(NOW))).toBe(
      false,
    );
  });
});

describe('field encryption', () => {
  const cipher = new FieldCipher('11'.repeat(32));

  it('round-trips, uses a fresh IV each time, and detects tampering', () => {
    const a = cipher.encrypt('9876543210');
    const b = cipher.encrypt('9876543210');
    expect(a.equals(b)).toBe(false);
    expect(cipher.decrypt(a)).toBe('9876543210');
    const tampered = Buffer.from(a);
    tampered[tampered.length - 1]! ^= 1;
    expect(() => cipher.decrypt(tampered)).toThrow();
    expect(a.toString('utf8')).not.toContain('9876543210');
  });

  it('gives a stable lookup hash that differs per key', () => {
    expect(cipher.lookupHash('x').equals(cipher.lookupHash('x'))).toBe(true);
    expect(new FieldCipher('22'.repeat(32)).lookupHash('x').equals(cipher.lookupHash('x'))).toBe(
      false,
    );
  });

  it('refuses a short key and masks values', () => {
    expect(() => new FieldCipher('abcd')).toThrow(/32 bytes/);
    expect(mask('123456789012')).toBe('XXXXXXXX9012');
  });

  it('binds a checkout amount to its order', () => {
    const sig = signCheckout('s', 'order-1', 50_000);
    expect(verifyCheckout('s', 'order-1', 50_000, sig)).toBe(true);
    expect(verifyCheckout('s', 'order-1', 100, sig)).toBe(false);
    expect(verifyCheckout('s', 'order-2', 50_000, sig)).toBe(false);
    expect(verifyCheckout('other', 'order-1', 50_000, sig)).toBe(false);
    expect(verifyCheckout('s', 'order-1', 50_000, 'short')).toBe(false);
  });
});
