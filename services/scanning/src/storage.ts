import { GetObjectCommand, NoSuchKey, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

/** Where sheet images live (bucket ph-scanning; scanning writes, evaluation may read). */
export interface SheetStore {
  /** Writes a sheet image; the key includes its checksum, so the same key always holds the same bytes. */
  putSheet(key: string, bytes: Buffer): Promise<void>;
  /** The image's bytes, or undefined if there is no such object. */
  readSheet(key: string): Promise<Buffer | undefined>;
}

/** sheets/{exam}/{shift}/{roll}/{serial}/{sha256}.png (data-model.md §13). */
export const sheetObjectKey = (
  s: { examId: string; shiftId: string; rollNo: string; serial: string },
  sha256Hex: string,
): string => `sheets/${s.examId}/${s.shiftId}/${s.rollNo}/${s.serial}/${sha256Hex}.png`;

export interface S3SheetStoreOptions {
  readonly endpoint: string;
  readonly region: string;
  readonly forcePathStyle: boolean;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly bucket: string;
}

export class S3SheetStore implements SheetStore {
  readonly #client: S3Client;

  constructor(private readonly options: S3SheetStoreOptions) {
    this.#client = new S3Client({
      endpoint: options.endpoint,
      region: options.region,
      forcePathStyle: options.forcePathStyle,
      credentials: { accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey },
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }

  async putSheet(key: string, bytes: Buffer): Promise<void> {
    await this.#client.send(
      new PutObjectCommand({
        Bucket: this.options.bucket,
        Key: key,
        Body: bytes,
        ContentType: 'image/png',
        ContentLength: bytes.length,
      }),
    );
  }

  async readSheet(key: string): Promise<Buffer | undefined> {
    try {
      const res = await this.#client.send(
        new GetObjectCommand({ Bucket: this.options.bucket, Key: key }),
      );
      const bytes = await res.Body?.transformToByteArray();
      return bytes ? Buffer.from(bytes) : undefined;
    } catch (err) {
      if (err instanceof NoSuchKey || (err as { name?: string }).name === 'NotFound') {
        return undefined;
      }
      throw err;
    }
  }
}

/** For tests: images in memory, with a count of writes per key. */
export class MemorySheetStore implements SheetStore {
  readonly objects = new Map<string, Buffer>();
  readonly writes = new Map<string, number>();

  putSheet(key: string, bytes: Buffer): Promise<void> {
    this.objects.set(key, bytes);
    this.writes.set(key, (this.writes.get(key) ?? 0) + 1);
    return Promise.resolve();
  }

  readSheet(key: string): Promise<Buffer | undefined> {
    return Promise.resolve(this.objects.get(key));
  }
}
