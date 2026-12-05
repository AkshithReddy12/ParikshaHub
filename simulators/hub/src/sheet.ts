import { createHash } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';

/** Questions on every answer sheet (SRS §6.7). */
export const QUESTIONS = 150;
const OPTIONS = ['A', 'B', 'C', 'D'] as const;

/**
 * What the simulated scanner writes into each image: a PNG `tEXt` chunk with the keyword `ph-omr` holding this JSON.
 * It stands in for optical mark recognition, which reads the same facts from the bubbles of a real scan. A response is
 * '' (left blank), one or more options ('A', 'AC') or '?' (the scanner could not tell).
 */
export interface OmrRecord {
  readonly v: 1;
  readonly rollNo: string;
  readonly serial: string;
  readonly responses: readonly string[];
}

export const OMR_KEYWORD = 'ph-omr';

export interface SheetSpec {
  readonly examId: string;
  readonly shiftId: string;
  readonly rollNo: string;
  readonly serial: string;
  readonly responses: readonly string[];
  /** Varies the scanned pixels, so two scans of the same sheet differ (a rescan has a new checksum). */
  readonly scan?: number;
  /** Image size in pixels; 8-bit grayscale. The default is about 350 KB, like a compressed 150 dpi scan. */
  readonly width?: number;
  readonly height?: number;
  /** Leave out the recognition data: the sheet uploads fine but cannot be read by machine. */
  readonly unreadable?: boolean;
}

/** The logical sheet key (FR-SCAN-003): `{exam}:{shift}:{roll}:{serial}`. */
export const sheetKey = (s: Pick<SheetSpec, 'examId' | 'shiftId' | 'rollNo' | 'serial'>): string =>
  `${s.examId}:${s.shiftId}:${s.rollNo}:${s.serial}`;

/** A small deterministic generator (mulberry32), so a batch built from a seed is the same every time. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Typical marking: mostly one option, some blanks, a few double marks and a few the scanner cannot read. */
export function randomResponses(seed: number): string[] {
  const next = prng(seed);
  return Array.from({ length: QUESTIONS }, () => {
    const r = next();
    const option = OPTIONS[Math.floor(next() * 4)]!;
    if (r < 0.08) return '';
    if (r < 0.1)
      return `${option}${OPTIONS[(OPTIONS.indexOf(option) + 1) % 4]}`.split('').sort().join('');
    if (r < 0.11) return '?';
    return option;
  });
}

const chunk = (type: string, data: Buffer) => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
};

/** Draws a scanned answer sheet: a grayscale PNG of scanner noise carrying the recognition data. */
export function drawSheet(spec: SheetSpec): Buffer {
  const width = spec.width ?? 500;
  const height = spec.height ?? 700;
  const seed = createHash('sha256')
    .update(`${sheetKey(spec)}:${spec.scan ?? 1}`)
    .digest()
    .readUInt32BE(0);
  const next = prng(seed);
  const raw = Buffer.alloc((width + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width + 1);
    raw[row] = 0; // filter: none
    for (let x = 1; x <= width; x++) raw[row + x] = 200 + Math.floor(next() * 56);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 0; // grayscale
  const record: OmrRecord = {
    v: 1,
    rollNo: spec.rollNo,
    serial: spec.serial,
    responses: spec.responses,
  };
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    ...(spec.unreadable
      ? []
      : [chunk('tEXt', Buffer.from(`${OMR_KEYWORD}\0${JSON.stringify(record)}`, 'latin1'))]),
    chunk('IDAT', deflateSync(raw, { level: 1 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export const sha256Hex = (bytes: Buffer): string =>
  createHash('sha256').update(bytes).digest('hex');
