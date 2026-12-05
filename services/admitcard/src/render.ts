import { createHash, createHmac } from 'node:crypto';
import {
  PDFDocument,
  StandardFonts,
  rgb,
  type PDFFont,
  type PDFImage,
  type PDFPage,
} from 'pdf-lib';
import QRCode from 'qrcode';
import type { Printable, Venue } from './schema.js';

/** Everything printed on one admit card (FR-CARD-001). */
export interface CardContent {
  readonly candidateId: string;
  readonly version: number;
  readonly examId: string;
  readonly rollNo: string;
  readonly applicationId: string;
  readonly printable: Printable;
  readonly needsGroundFloor: boolean;
  readonly needsScribe: boolean;
  readonly centreCode: string;
  readonly shiftId: string;
  readonly venue: Venue;
  /** What the QR code holds: the signed token, never the roll number (FR-CARD-010). */
  readonly qrText: string;
  readonly photo: Buffer;
  readonly signature: Buffer;
}

/** A card that cannot be drawn from its inputs (retrying will not help). */
export class CardInputError extends Error {}

/**
 * The QR token of a card version: an HMAC of the candidate and version under a secret only admitcard holds. It cannot
 * be guessed or forged, carries no personal data, and is the same on every retry, so a re-rendered card is identical.
 * Only its sha256 is stored (`admit_card.qr_token_hash`); the public QR check (a later PR) looks cards up by that hash.
 */
export function qrToken(secret: string, candidateId: string, version: number): string {
  return createHmac('sha256', secret).update(`card:${candidateId}:${version}`).digest('base64url');
}

export const qrTokenHash = (token: string): Buffer => createHash('sha256').update(token).digest();

/** The text in the QR code: a fixed prefix and the token. */
export const qrText = (token: string): string => `PHCARD1:${token}`;

/** Masked name for public views (FR-CARD-010): first letter and last-name initial, e.g. "R. K.". */
export function maskedName(fullName: string): string {
  const parts = fullName.trim().split(/\s+/);
  const first = parts[0]?.[0] ?? '?';
  const last = parts.length > 1 ? parts.at(-1)![0] : undefined;
  return last ? `${first.toUpperCase()}. ${last.toUpperCase()}.` : `${first.toUpperCase()}.`;
}

/** The deterministic object key (FR-CARD-004): a retry overwrites the same object. */
export const cardObjectKey = (candidateId: string, version: number): string =>
  `cards/${candidateId}/v${version}.pdf`;

const FIXED_DATE = new Date('2026-01-01T00:00:00Z');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "14 Feb 2027, 09:30 IST", computed without the host's locale or time zone. */
export function istDateTime(iso: string): string {
  const t = new Date(Date.parse(iso) + 330 * 60_000);
  const hh = String(t.getUTCHours()).padStart(2, '0');
  const mm = String(t.getUTCMinutes()).padStart(2, '0');
  return `${t.getUTCDate()} ${MONTHS[t.getUTCMonth()]} ${t.getUTCFullYear()}, ${hh}:${mm} IST`;
}

const istTime = (iso: string) => istDateTime(iso).split(', ')[1]!;
const istDate = (iso: string) => istDateTime(iso).split(', ')[0]!;

/** The standard PDF fonts cover printable ASCII here; anything else prints as "?" (a Unicode font is a later step). */
const printable = (text: string) => text.replace(/[^\x20-\x7e]/g, '?');

async function embedImage(doc: PDFDocument, bytes: Buffer, what: string): Promise<PDFImage> {
  try {
    if (bytes[0] === 0x89 && bytes[1] === 0x50) return await doc.embedPng(bytes);
    if (bytes[0] === 0xff && bytes[1] === 0xd8) return await doc.embedJpg(bytes);
  } catch (err) {
    throw new CardInputError(`${what} cannot be read: ${(err as Error).message}`);
  }
  throw new CardInputError(`${what} is neither PNG nor JPEG`);
}

function drawQr(page: PDFPage, text: string, x: number, y: number, size: number): void {
  const qr = QRCode.create(text, { errorCorrectionLevel: 'M' });
  const n = qr.modules.size;
  const quiet = 2;
  const cell = size / (n + 2 * quiet);
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (!qr.modules.get(r, c)) continue;
      page.drawRectangle({
        x: x + (c + quiet) * cell,
        y: y + size - (r + quiet + 1) * cell,
        width: cell,
        height: cell,
        color: rgb(0, 0, 0),
      });
    }
  }
}

/**
 * Draws the admit card as a one-page A4 PDF. Deterministic: the same content gives the same bytes (fixed document
 * dates), so a retried job writes an identical object.
 */
export async function renderCard(card: CardContent): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.setTitle(`Admit card ${card.rollNo} v${card.version}`);
  doc.setAuthor('ParikshaHub');
  doc.setProducer('ParikshaHub admitcard');
  doc.setCreator('ParikshaHub admitcard');
  doc.setCreationDate(FIXED_DATE);
  doc.setModificationDate(FIXED_DATE);
  const page = doc.addPage([595.28, 841.89]);
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const photo = await embedImage(doc, card.photo, 'photo');
  const signature = await embedImage(doc, card.signature, 'signature');

  const text = (value: string, x: number, y: number, size = 10, font: PDFFont = regular) =>
    page.drawText(printable(value), { x, y, size, font, color: rgb(0, 0, 0) });
  const field = (label: string, value: string, y: number) => {
    text(label, 40, y, 9, bold);
    text(value, 190, y, 10);
  };

  text('ADMIT CARD', 40, 790, 20, bold);
  text(`${card.examId}  |  Card version ${card.version}`, 40, 770, 10);
  page.drawLine({ start: { x: 40, y: 760 }, end: { x: 555, y: 760 }, thickness: 1 });

  page.drawImage(photo, { x: 445, y: 615, width: 110, height: 135 });
  page.drawImage(signature, { x: 445, y: 575, width: 110, height: 35 });

  const p = card.printable;
  let y = 735;
  const rows: [string, string][] = [
    ['Name', p.fullName],
    ['Date of birth', p.dob],
    ['Gender', p.gender],
    ["Father's / mother's name", p.guardianName],
    ['Roll number', card.rollNo],
    ['Application ID', card.applicationId],
    ['Photo ID', `${p.photoIdType}, ending ${p.photoIdLast4}`],
  ];
  for (const [label, value] of rows) {
    field(label, value, y);
    y -= 20;
  }

  y -= 10;
  text('EXAMINATION', 40, y, 11, bold);
  y -= 22;
  const v = card.venue;
  const venueRows: [string, string][] = [
    ['Exam date', istDate(v.startsAt)],
    ['Shift', `${card.shiftId}, starts ${istTime(v.startsAt)}`],
    ['Reporting time', istTime(v.reportingAt)],
    ['Gate closes', istTime(v.gateClosesAt)],
    ['Centre', `${v.name} (${card.centreCode})`],
    ['Address', v.address],
  ];
  for (const [label, value] of venueRows) {
    field(label, value, y);
    y -= 20;
  }
  if (card.needsGroundFloor || card.needsScribe) {
    field(
      'Arrangements',
      card.needsScribe ? 'Ground-floor seat with a scribe' : 'Ground-floor seat',
      y,
    );
    y -= 20;
  }

  drawQr(page, card.qrText, 40, y - 150, 140);
  text('Scan to check this card is current.', 190, y - 30, 9);

  y -= 190;
  text('INSTRUCTIONS', 40, y, 11, bold);
  const instructions = [
    `Bring the original ${p.photoIdType} whose number ends ${p.photoIdLast4}; it must match this card.`,
    'Report by the reporting time. The gate closes at the time shown; late candidates are not admitted.',
    'Only the latest version of this card is valid. The QR code shows whether it is current.',
  ];
  for (const line of instructions) {
    y -= 16;
    text(`- ${line}`, 40, y, 9);
  }
  return Buffer.from(await doc.save());
}
