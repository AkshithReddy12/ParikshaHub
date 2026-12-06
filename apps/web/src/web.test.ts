import { describe, expect, it } from 'vitest';
import { ApiError, describeError, toApiError } from './api';
import { tokenFrom } from './qr';
import { MENU, ROLES, isRole } from './roles';
import { readSession } from './session';

const TOKEN = 'a'.repeat(40) + '-_9';

describe('web helpers', () => {
  it('reads the token from what an admit card QR code holds', () => {
    expect(tokenFrom(`PHCARD1:${TOKEN}`)).toBe(TOKEN);
    expect(tokenFrom(`  ${TOKEN}\n`)).toBe(TOKEN);
    expect(tokenFrom('PHCARD1:short')).toBeNull();
    expect(tokenFrom(`${TOKEN}x`)).toBeNull();
    expect(tokenFrom('PHCARD1:../../admin')).toBeNull();
  });

  it("turns the API's error body into a message, and anything else into a generic one", () => {
    const e = toApiError(409, {
      error: { code: 'USERNAME_TAKEN', message: 'That username is taken' },
    });
    expect(e).toMatchObject({
      status: 409,
      code: 'USERNAME_TAKEN',
      message: 'That username is taken',
    });
    expect(toApiError(502, '<html>')).toMatchObject({ code: 'HTTP_502' });
    expect(describeError(new ApiError(429, 'RATE_LIMITED', 'x'))).toMatch(/Wait a minute/);
    expect(describeError(new TypeError('fetch failed'))).toMatch(/Cannot reach/);
  });

  it('keeps a stored session only while it is well formed and unexpired', () => {
    const now = Date.parse('2027-01-01T10:00:00Z');
    const stored = (s: object) => JSON.stringify(s);
    const ok = {
      token: 't',
      role: 'CONTROLLER',
      username: 'demo.controller',
      expiresAt: '2027-01-01T10:30:00Z',
    };
    expect(readSession(stored(ok), now)).toEqual(ok);
    expect(readSession(stored({ ...ok, expiresAt: '2027-01-01T09:59:59Z' }), now)).toBeNull();
    expect(readSession(stored({ ...ok, role: 'ROOT' }), now)).toBeNull();
    expect(readSession('{not json', now)).toBeNull();
    expect(readSession(null, now)).toBeNull();
  });

  it('has a menu for every role the gateway issues, with no route listed twice', () => {
    for (const role of ROLES) {
      expect(isRole(role)).toBe(true);
      const routes = MENU[role].map((m) => m.to);
      expect(new Set(routes).size).toBe(routes.length);
    }
    expect(isRole('candidate')).toBe(false);
  });
});

describe('candidate helpers', () => {
  it('asks for the documents a declaration needs, as the application service checks', async () => {
    const { documentsNeeded } = await import('./demo');
    const codes = (c: string, a: boolean) => documentsNeeded(c, a).map((d) => d.code);
    expect(codes('GEN', false)).toEqual(['MARKS_10TH', 'PHOTO_ID']);
    expect(codes('SC', false)).toEqual(['MARKS_10TH', 'PHOTO_ID', 'CASTE']);
    expect(codes('GEN', true)).toEqual(['MARKS_10TH', 'PHOTO_ID', 'DISABILITY']);
  });

  it('refuses a file of the wrong type or size before uploading it', async () => {
    const { checkFile } = await import('./upload');
    const f = (type: string, size: number) => new File([new Uint8Array(size)], 'f', { type });
    expect(checkFile(f('image/png', 10), 'PHOTO')).toBeNull();
    expect(checkFile(f('application/pdf', 10), 'PHOTO')).toMatch(/JPEG or PNG/);
    expect(checkFile(f('application/pdf', 10), 'DOCUMENT')).toBeNull();
    expect(checkFile(f('image/gif', 10), 'DOCUMENT')).toMatch(/PDF, JPEG or PNG/);
    expect(checkFile(f('image/png', 0), 'SIGNATURE')).toMatch(/empty/);
    expect(checkFile(f('image/png', 2 * 1024 * 1024 + 1), 'PHOTO')).toMatch(/2 MB/);
  });

  it('formats money and codes', async () => {
    const { rupees, words } = await import('./format');
    expect(rupees(50_000)).toBe('₹500.00');
    expect(words('SEAT_CHANGED')).toBe('Seat changed');
  });

  it('hashes like the server does', async () => {
    const { sha256Hex } = await import('./upload');
    expect(await sha256Hex(new TextEncoder().encode('abc').buffer)).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});
