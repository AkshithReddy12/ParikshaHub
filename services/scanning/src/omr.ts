import { crc32, inflateSync } from 'node:zlib';
import { z } from 'zod';

/** Questions per sheet (SRS §6.7); responses are stored one row per question. */
export const QUESTIONS = 150;

/** The image cannot be used at all: quarantined, the batch carries on (FR-SCAN-005). */
export class CorruptImageError extends Error {}

export type SheetReading =
  | { readonly readable: true; readonly responses: readonly string[] }
  | {
      readonly readable: false;
      readonly reason: 'NO_OMR_DATA' | 'ROLL_MISMATCH';
      readonly responses: readonly string[];
    };

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const OMR_KEYWORD = 'ph-omr';
const mark = z.string().regex(/^(?:|[A-D]{1,4}|\?)$/);
const omrRecord = z.object({
  v: z.literal(1),
  rollNo: z.string(),
  serial: z.string(),
  responses: z.array(mark).length(QUESTIONS),
});

const unreadable = (reason: 'NO_OMR_DATA' | 'ROLL_MISMATCH'): SheetReading => ({
  readable: false,
  reason,
  responses: Array.from({ length: QUESTIONS }, () => '?'),
});

/**
 * Reads a scanned sheet. The image must be a whole PNG (signature, every chunk's CRC, pixel data that inflates to the
 * declared size); otherwise it is corrupt. The answers come from the scanner's recognition record (a `tEXt` chunk
 * `ph-omr`, the stand-in for optical mark recognition): missing, malformed or for another roll number, the sheet is
 * kept but not machine-readable, every response '?'.
 */
export function readSheet(
  bytes: Buffer,
  expected: { rollNo: string; serial: string },
): SheetReading {
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new CorruptImageError('not a PNG');
  }
  let offset = 8;
  let header: { width: number; height: number; depth: number; colour: number } | undefined;
  const pixels: Buffer[] = [];
  let record: string | undefined;
  let ended = false;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > bytes.length) throw new CorruptImageError('truncated chunk');
    const body = bytes.subarray(offset + 4, offset + 8 + length);
    if (crc32(body) !== bytes.readUInt32BE(offset + 8 + length)) {
      throw new CorruptImageError('chunk checksum mismatch');
    }
    const type = body.subarray(0, 4).toString('latin1');
    const data = body.subarray(4);
    if (type === 'IHDR') {
      header = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        depth: data[8]!,
        colour: data[9]!,
      };
    } else if (type === 'IDAT') {
      pixels.push(data);
    } else if (type === 'tEXt') {
      const nul = data.indexOf(0);
      if (nul > 0 && data.subarray(0, nul).toString('latin1') === OMR_KEYWORD) {
        record = data.subarray(nul + 1).toString('latin1');
      }
    } else if (type === 'IEND') {
      ended = true;
      break;
    }
    offset = end;
  }
  if (!header || pixels.length === 0 || !ended) throw new CorruptImageError('incomplete PNG');
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[header.colour];
  if (!channels || header.depth !== 8) throw new CorruptImageError('unsupported pixel format');
  let inflated: Buffer;
  try {
    inflated = inflateSync(Buffer.concat(pixels));
  } catch {
    throw new CorruptImageError('pixel data cannot be decoded');
  }
  if (inflated.length !== (header.width * channels + 1) * header.height) {
    throw new CorruptImageError('pixel data has the wrong size');
  }

  if (record === undefined) return unreadable('NO_OMR_DATA');
  let parsed: z.output<typeof omrRecord>;
  try {
    const result = omrRecord.safeParse(JSON.parse(record));
    if (!result.success) return unreadable('NO_OMR_DATA');
    parsed = result.data;
  } catch {
    return unreadable('NO_OMR_DATA');
  }
  if (parsed.rollNo !== expected.rollNo || parsed.serial !== expected.serial) {
    return unreadable('ROLL_MISMATCH');
  }
  return { readable: true, responses: parsed.responses };
}
