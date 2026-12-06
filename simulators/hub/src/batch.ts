import { drawSheet, randomResponses, sha256Hex, sheetKey, type SheetSpec } from './sheet.js';

export interface SampleSheet {
  readonly sheetKey: string;
  readonly rollNo: string;
  readonly serial: string;
  readonly sha256: string;
  readonly bytes: Buffer;
  /** What the candidate marked, as the scanner recorded it: the answers the ingest must store. */
  readonly responses: readonly string[];
}

export interface Batch {
  readonly batchId: string;
  readonly examId: string;
  readonly shiftId: string;
  readonly sheets: readonly SampleSheet[];
}

export interface BatchOptions {
  readonly batchId: string;
  readonly examId?: string;
  readonly shiftId?: string;
  readonly count: number;
  /** Roll numbers run from this one (R000000001 style). */
  readonly firstRoll?: number;
  readonly seed?: number;
  readonly width?: number;
  readonly height?: number;
  /** Sheet indexes (0-based) to draw without recognition data. */
  readonly unreadable?: readonly number[];
}

export const rollNo = (n: number): string => `R${String(n).padStart(9, '0')}`;

/** A batch of sample sheets with known answers (one sheet per candidate, serial 1). Same options, same bytes. */
export function makeBatch(options: BatchOptions): Batch {
  const examId = options.examId ?? 'EXAM-2026';
  const shiftId = options.shiftId ?? 'S1';
  const firstRoll = options.firstRoll ?? 1;
  const seed = options.seed ?? 1;
  const sheets = Array.from({ length: options.count }, (_v, i) => {
    const spec: SheetSpec = {
      examId,
      shiftId,
      rollNo: rollNo(firstRoll + i),
      serial: '1',
      responses: randomResponses(seed * 1_000_003 + firstRoll + i),
      ...(options.width ? { width: options.width } : {}),
      ...(options.height ? { height: options.height } : {}),
      ...(options.unreadable?.includes(i) ? { unreadable: true } : {}),
    };
    const bytes = drawSheet(spec);
    return {
      sheetKey: sheetKey(spec),
      rollNo: spec.rollNo,
      serial: spec.serial,
      sha256: sha256Hex(bytes),
      bytes,
      responses: spec.responses,
    };
  });
  return { batchId: options.batchId, examId, shiftId, sheets };
}
