import type { Redis } from 'ioredis';
import type { Logger } from 'pino';

/** A short-lived cache of QR answers. Best effort: a failing cache never fails a check (the database answers). */
export interface QrCache {
  get(tokenHashHex: string): Promise<string | null>;
  set(tokenHashHex: string, body: string, ttlSeconds: number): Promise<void>;
  forget(tokenHashHexes: readonly string[]): Promise<void>;
}

/** Redis keys `qr:{tokenHash}` (data-model.md §11). */
export class RedisQrCache implements QrCache {
  constructor(
    private readonly redis: Redis,
    private readonly logger: Logger,
    private readonly prefix = 'qr:',
  ) {}

  async get(hash: string): Promise<string | null> {
    try {
      return await this.redis.get(this.prefix + hash);
    } catch (err) {
      this.logger.warn({ err }, 'qr cache unavailable; reading the database');
      return null;
    }
  }

  async set(hash: string, body: string, ttlSeconds: number): Promise<void> {
    try {
      await this.redis.set(this.prefix + hash, body, 'EX', ttlSeconds);
    } catch (err) {
      this.logger.warn({ err }, 'qr cache unavailable; not cached');
    }
  }

  async forget(hashes: readonly string[]): Promise<void> {
    if (hashes.length === 0) return;
    try {
      await this.redis.del(...hashes.map((h) => this.prefix + h));
    } catch (err) {
      // The entry expires on its own within the cache TTL.
      this.logger.warn({ err }, 'qr cache unavailable; entries expire on their own');
    }
  }
}

/** For tests and for running without Redis. */
export class MemoryQrCache implements QrCache {
  readonly entries = new Map<string, string>();
  get(hash: string) {
    return Promise.resolve(this.entries.get(hash) ?? null);
  }
  set(hash: string, body: string) {
    this.entries.set(hash, body);
    return Promise.resolve();
  }
  forget(hashes: readonly string[]) {
    for (const h of hashes) this.entries.delete(h);
    return Promise.resolve();
  }
}
