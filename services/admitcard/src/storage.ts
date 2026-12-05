import { GetObjectCommand, NoSuchKey, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

/** What admitcard needs from object storage (ADR-004): its own `ph-cards`, and read-only `ph-application`. */
export interface CardStore {
  /** A photo or signature the candidate uploaded, or undefined if it does not exist. */
  readUpload(key: string): Promise<Buffer | undefined>;
  /** Writes a card PDF (a retry overwrites the same key). */
  putCard(key: string, bytes: Buffer): Promise<void>;
  /** The card's bytes, or undefined (tests and checks). */
  readCard(key: string): Promise<Buffer | undefined>;
  /** A short-lived URL the candidate's browser can download the card from (FR-CARD-012). */
  presignCard(key: string, expiresInSeconds: number, filename: string): Promise<string>;
}

export interface S3CardStoreOptions {
  readonly endpoint: string;
  /** The address browsers reach; download URLs are signed for it. */
  readonly publicEndpoint: string;
  readonly region: string;
  readonly forcePathStyle: boolean;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly cardsBucket: string;
  readonly uploadsBucket: string;
}

export class S3CardStore implements CardStore {
  readonly #internal: S3Client;
  readonly #public: S3Client;

  constructor(private readonly options: S3CardStoreOptions) {
    const base = {
      region: options.region,
      forcePathStyle: options.forcePathStyle,
      credentials: { accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey },
      requestChecksumCalculation: 'WHEN_REQUIRED' as const,
      responseChecksumValidation: 'WHEN_REQUIRED' as const,
    };
    this.#internal = new S3Client({ ...base, endpoint: options.endpoint });
    this.#public = new S3Client({ ...base, endpoint: options.publicEndpoint });
  }

  readUpload(key: string): Promise<Buffer | undefined> {
    return this.#get(this.options.uploadsBucket, key);
  }

  readCard(key: string): Promise<Buffer | undefined> {
    return this.#get(this.options.cardsBucket, key);
  }

  async putCard(key: string, bytes: Buffer): Promise<void> {
    await this.#internal.send(
      new PutObjectCommand({
        Bucket: this.options.cardsBucket,
        Key: key,
        Body: bytes,
        ContentType: 'application/pdf',
        ContentLength: bytes.length,
      }),
    );
  }

  presignCard(key: string, expiresIn: number, filename: string): Promise<string> {
    return getSignedUrl(
      this.#public,
      new GetObjectCommand({
        Bucket: this.options.cardsBucket,
        Key: key,
        ResponseContentType: 'application/pdf',
        ResponseContentDisposition: `attachment; filename="${filename}"`,
      }),
      { expiresIn },
    );
  }

  async #get(bucket: string, key: string): Promise<Buffer | undefined> {
    try {
      const res = await this.#internal.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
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

/** For tests: uploads and cards in memory; counts writes per key. */
export class MemoryCardStore implements CardStore {
  readonly uploads = new Map<string, Buffer>();
  readonly cards = new Map<string, Buffer>();
  readonly writes = new Map<string, number>();

  readUpload(key: string): Promise<Buffer | undefined> {
    return Promise.resolve(this.uploads.get(key));
  }

  readCard(key: string): Promise<Buffer | undefined> {
    return Promise.resolve(this.cards.get(key));
  }

  putCard(key: string, bytes: Buffer): Promise<void> {
    this.cards.set(key, Buffer.from(bytes));
    this.writes.set(key, (this.writes.get(key) ?? 0) + 1);
    return Promise.resolve();
  }

  presignCard(key: string, expiresIn: number): Promise<string> {
    return Promise.resolve(`memory://${key}?expires=${expiresIn}`);
  }
}
