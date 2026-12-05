import { GetObjectCommand, NoSuchKey, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

/** What the application service needs from object storage (ADR-004: S3 API only). */
export interface ObjectStore {
  /** A URL the browser can PUT exactly this file to, until it expires. */
  presignPut(
    key: string,
    contentType: string,
    bytes: number,
    expiresInSeconds: number,
  ): Promise<string>;
  /** The object's bytes, or undefined if it does not exist (or is larger than `maxBytes`). */
  read(key: string, maxBytes: number): Promise<Buffer | undefined>;
  /** Writes an object from this service (never from a browser). */
  put(key: string, bytes: Buffer, contentType: string): Promise<void>;
}

export interface S3StoreOptions {
  readonly endpoint: string;
  /** The address browsers reach; presigned URLs are signed for it. */
  readonly publicEndpoint: string;
  readonly region: string;
  readonly forcePathStyle: boolean;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly bucket: string;
}

export class S3Store implements ObjectStore {
  readonly #internal: S3Client;
  readonly #public: S3Client;
  readonly #bucket: string;

  constructor(options: S3StoreOptions) {
    const base = {
      region: options.region,
      forcePathStyle: options.forcePathStyle,
      credentials: { accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey },
      // Checksums are verified by this service after upload (SHA-256 of the bytes), not by the SDK.
      requestChecksumCalculation: 'WHEN_REQUIRED' as const,
      responseChecksumValidation: 'WHEN_REQUIRED' as const,
    };
    this.#internal = new S3Client({ ...base, endpoint: options.endpoint });
    this.#public = new S3Client({ ...base, endpoint: options.publicEndpoint });
    this.#bucket = options.bucket;
  }

  presignPut(key: string, contentType: string, bytes: number, expiresIn: number): Promise<string> {
    const command = new PutObjectCommand({
      Bucket: this.#bucket,
      Key: key,
      ContentType: contentType,
      ContentLength: bytes,
    });
    return getSignedUrl(this.#public, command, {
      expiresIn,
      signableHeaders: new Set(['content-type', 'content-length']),
    });
  }

  async put(key: string, bytes: Buffer, contentType: string): Promise<void> {
    await this.#internal.send(
      new PutObjectCommand({
        Bucket: this.#bucket,
        Key: key,
        Body: bytes,
        ContentType: contentType,
        ContentLength: bytes.length,
      }),
    );
  }

  async read(key: string, maxBytes: number): Promise<Buffer | undefined> {
    try {
      const res = await this.#internal.send(
        new GetObjectCommand({ Bucket: this.#bucket, Key: key }),
      );
      if ((res.ContentLength ?? 0) > maxBytes) return undefined;
      const bytes = await res.Body?.transformToByteArray();
      return bytes ? Buffer.from(bytes) : undefined;
    } catch (err) {
      if (err instanceof NoSuchKey || (err as { name?: string }).name === 'NotFound')
        return undefined;
      throw err;
    }
  }
}

/** The file's real type from its first bytes (FR-DOC-003: by content, not extension). */
export function sniffContentType(
  bytes: Buffer,
): 'application/pdf' | 'image/jpeg' | 'image/png' | undefined {
  if (bytes.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'image/png';
  }
  return undefined;
}
