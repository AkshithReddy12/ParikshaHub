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

describe('exam setup checks (as the catalog checks them)', () => {
  it('holds seats per shift to 200..1,200 and scribes to the ground floor', async () => {
    const { capacityProblem } = await import('./setup');
    const seats = (generalSeats: number, groundFloorSeats: number, scribeSlots: number) =>
      capacityProblem({ generalSeats, groundFloorSeats, scribeSlots });
    expect(seats(400, 100, 10)).toBeNull();
    expect(seats(100, 100, 0)).toBeNull();
    expect(seats(1_100, 100, 100)).toBeNull();
    expect(seats(100, 99, 0)).toMatch(/200 to 1200 \(now 199\)/);
    expect(seats(1_101, 100, 0)).toMatch(/now 1201/);
    expect(seats(400, 10, 11)).toMatch(/Scribe slots/);
    expect(seats(400.5, 100, 0)).toMatch(/whole numbers/);
    expect(seats(Number.NaN, 100, 0)).toMatch(/whole numbers/);
  });

  it('reads nearby districts and refuses unknown, itself and repeats', async () => {
    const { nearbyProblem, parseCodes } = await import('./setup');
    expect(parseCodes(' d02, D03  d04,,')).toEqual(['D02', 'D03', 'D04']);
    const known = ['D01', 'D02', 'D03'];
    expect(nearbyProblem('D01', ['D02', 'D03'], known)).toBeNull();
    expect(nearbyProblem('D01', [], known)).toBeNull();
    expect(nearbyProblem('D01', ['D09'], known)).toMatch(/Unknown district D09/);
    expect(nearbyProblem('D01', ['D01'], known)).toMatch(/near itself/);
    expect(nearbyProblem('D01', ['D02', 'D02'], known)).toMatch(/twice/);
  });

  it('checks codes and the order of a shift’s times', async () => {
    const { isCode, shiftTimesProblem } = await import('./setup');
    expect(isCode('C0101')).toBe(true);
    expect(isCode('c0101')).toBe(false);
    expect(isCode('')).toBe(false);
    const t = (reportingAt: string, gateClosesAt: string, startsAt: string) =>
      shiftTimesProblem({ reportingAt, gateClosesAt, startsAt });
    expect(t('2027-03-14T03:00:00Z', '2027-03-14T03:45:00Z', '2027-03-14T04:00:00Z')).toBeNull();
    expect(t('2027-03-14T03:00:00Z', '2027-03-14T04:00:00Z', '2027-03-14T04:00:00Z')).toBeNull();
    expect(t('2027-03-14T03:45:00Z', '2027-03-14T03:45:00Z', '2027-03-14T04:00:00Z')).toMatch(
      /Reporting/,
    );
    expect(t('2027-03-14T03:00:00Z', '2027-03-14T04:30:00Z', '2027-03-14T04:00:00Z')).toMatch(
      /gate/,
    );
    expect(t('', '2027-03-14T04:30:00Z', '2027-03-14T04:00:00Z')).toMatch(/all three/);
  });

  it('round-trips a time through the datetime-local input', async () => {
    const { fromLocalInput, toLocalInput } = await import('./setup');
    const iso = '2027-03-14T04:00:00.000Z';
    expect(fromLocalInput(toLocalInput(iso))).toBe(iso);
    expect(fromLocalInput('')).toBeNull();
    expect(fromLocalInput('not a time')).toBeNull();
  });
});

describe('centre cancellation request', () => {
  it('always names the ticked shifts, even when they are all of them', async () => {
    const { cancelBody } = await import('./setup');
    // Every shift the page listed is ticked: still the list, never "every shift" (which would take one added since).
    expect(cancelBody(['S3', 'S1', 'S2'], '  Flooded  ', null)).toEqual({
      shiftIds: ['S1', 'S2', 'S3'],
      reason: 'Flooded',
    });
    expect(cancelBody(['S2'], 'Flooded', '2027-03-11T04:00:00.000Z')).toEqual({
      shiftIds: ['S2'],
      reason: 'Flooded',
      effectiveAt: '2027-03-11T04:00:00.000Z',
    });
  });

  it('names the shifts in the button', async () => {
    const { listed } = await import('./setup');
    expect(listed(['S1'])).toBe('S1');
    expect(listed(['S1', 'S3'])).toBe('S1 and S3');
    expect(listed(['S1', 'S2', 'S3'])).toBe('S1, S2 and S3');
  });
});
