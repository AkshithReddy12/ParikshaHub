import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { samplePng } from './png.js';
import {
  CardInputError,
  cardObjectKey,
  istDateTime,
  maskedName,
  qrText,
  qrToken,
  qrTokenHash,
  renderCard,
  type CardContent,
} from './render.js';

const card = (extra: Partial<CardContent> = {}): CardContent => ({
  candidateId: '00000000-0000-4000-8000-000000000001',
  version: 1,
  examId: 'EXAM-2026',
  rollNo: 'R2026000001',
  applicationId: '00000000-0000-4000-8000-0000000000a1',
  printable: {
    fullName: 'Ravi Kumar',
    dob: '2001-04-09',
    gender: 'MALE',
    guardianName: 'Suresh Kumar',
    photoIdType: 'AADHAAR',
    photoIdLast4: '4321',
  },
  needsGroundFloor: true,
  needsScribe: false,
  centreCode: 'C0101',
  shiftId: 'S1',
  venue: {
    name: 'Government School 1, District 1',
    address: '1 School Road, District 1',
    startsAt: '2027-02-14T04:00:00.000Z',
    reportingAt: '2027-02-14T02:30:00.000Z',
    gateClosesAt: '2027-02-14T03:30:00.000Z',
  },
  qrText: qrText(qrToken('a-secret-of-sixteen+', '00000000-0000-4000-8000-000000000001', 1)),
  photo: samplePng(120, 150, 1),
  signature: samplePng(120, 40, 2),
  ...extra,
});

describe('admit card rendering (FR-CARD-001)', () => {
  it('draws a one-page PDF, identical bytes for the same content (a retry overwrites the same object)', async () => {
    const a = await renderCard(card());
    const b = await renderCard(card());
    expect(a.subarray(0, 5).toString()).toBe('%PDF-');
    expect(a.equals(b)).toBe(true);
    const doc = await PDFDocument.load(a);
    expect(doc.getPageCount()).toBe(1);
    expect(doc.getTitle()).toBe('Admit card R2026000001 v1');
    // A different version is a different card.
    expect((await renderCard(card({ version: 2 }))).equals(a)).toBe(false);
  });

  it('refuses a photo that is not a PNG or JPEG, and keeps going with names outside the standard font', async () => {
    await expect(renderCard(card({ photo: Buffer.from('not an image') }))).rejects.toThrow(
      CardInputError,
    );
    const broken = Buffer.concat([samplePng(10, 10, 1).subarray(0, 40)]);
    await expect(renderCard(card({ photo: broken }))).rejects.toThrow(CardInputError);
    const hindi = card({ printable: { ...card().printable, fullName: 'रवि कुमार' } });
    expect((await renderCard(hindi)).length).toBeGreaterThan(1_000);
  });

  it('signs an unguessable QR token per card version; only its hash is kept (FR-CARD-010)', () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const v1 = qrToken('a-secret-of-sixteen+', id, 1);
    expect(qrToken('a-secret-of-sixteen+', id, 1)).toBe(v1);
    expect(qrToken('a-secret-of-sixteen+', id, 2)).not.toBe(v1);
    expect(qrToken('another-secret-16chars', id, 1)).not.toBe(v1);
    expect(v1).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(v1).not.toContain(id);
    expect(qrTokenHash(v1)).toHaveLength(32);
    expect(qrText(v1)).toBe(`PHCARD1:${v1}`);
  });

  it('masks names, keys objects by candidate and version, and prints times in IST', () => {
    expect(maskedName('Ravi Kumar')).toBe('R. K.');
    expect(maskedName('  anita  devi  sharma ')).toBe('A. S.');
    expect(maskedName('Ravi')).toBe('R.');
    expect(cardObjectKey('abc', 3)).toBe('cards/abc/v3.pdf');
    expect(istDateTime('2027-02-14T04:00:00.000Z')).toBe('14 Feb 2027, 09:30 IST');
  });
});
