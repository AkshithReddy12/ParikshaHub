import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';

/**
 * Field-level encryption for personal data stored in `*_enc bytea` columns (data-model.md conventions):
 * AES-256-GCM, stored as version byte || 12-byte IV || 16-byte tag || ciphertext. `lookupHash` is a keyed hash
 * (HMAC-SHA256) for equality search without decrypting.
 */
export class FieldCipher {
  readonly #key: Buffer;

  /** `key`: 32 bytes as 64 hex characters or base64. */
  constructor(key: string) {
    const bytes = /^[0-9a-f]{64}$/i.test(key)
      ? Buffer.from(key, 'hex')
      : Buffer.from(key, 'base64');
    if (bytes.length !== 32)
      throw new Error('field encryption key must be 32 bytes (64 hex characters or base64)');
    this.#key = bytes;
  }

  encrypt(plain: string): Buffer {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key, iv);
    const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return Buffer.concat([Buffer.from([1]), iv, cipher.getAuthTag(), body]);
  }

  decrypt(stored: Buffer): string {
    if (stored[0] !== 1) throw new Error('unknown field encryption version');
    const decipher = createDecipheriv('aes-256-gcm', this.#key, stored.subarray(1, 13));
    decipher.setAuthTag(stored.subarray(13, 29));
    return Buffer.concat([decipher.update(stored.subarray(29)), decipher.final()]).toString('utf8');
  }

  lookupHash(plain: string): Buffer {
    return createHmac('sha256', this.#key).update(`lookup:${plain}`).digest();
  }
}

/** Shows only the last `visible` characters, e.g. `XXXXXXXX1234`. */
export const mask = (value: string, visible = 4): string =>
  'X'.repeat(Math.max(0, value.length - visible)) + value.slice(-visible);
