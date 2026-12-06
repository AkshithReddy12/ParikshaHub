import { createHash, randomUUID } from 'node:crypto';
import { deflateSync, crc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { registeredCandidates } from './candidates.js';

/**
 * Scenario 5 through the running stack: a candidate whose admit card is READY (from Scenario 4) changes their photo
 * after the correction deadline. Their card is superseded at once, the public QR check shows the old card invalid
 * within 60 seconds, and only their card is drawn again, on the priority queue.
 */
const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:8080';

const api = async <T = Record<string, unknown>>(path: string, init: RequestInit = {}) => {
  const res = await fetch(`${BASE}/api/v1${path}`, {
    ...init,
    headers: { ...(init.body ? { 'content-type': 'application/json' } : {}), ...init.headers },
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
};

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
/** A real 8x8 PNG in a colour drawn from the seed (the card prints it). */
const png = (seed: string) => {
  const colour = createHash('sha256').update(seed).digest().subarray(0, 3);
  const row = Buffer.concat([Buffer.from([0]), ...Array.from({ length: 8 }, () => colour)]);
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(8, 0);
  header.writeUInt32BE(8, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: 8 }, () => row)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
};

async function waitFor<T>(
  what: string,
  probe: () => Promise<T | undefined>,
  timeoutMs = 60_000,
  intervalMs = 500,
): Promise<T> {
  const until = performance.now() + timeoutMs;
  while (performance.now() < until) {
    const value = await probe();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`timed out waiting for ${what}`);
}

interface MyCard {
  status: string;
  version?: number;
  priority?: string;
  centre?: string;
  qrToken?: string;
}

interface QrCheck {
  valid: boolean;
  status: string;
  cardVersion?: number;
  maskedName?: string;
  centre?: string;
  shift?: string;
}

/** The public check, as a gate scanner calls it: no login. Rate-limited per client, so polled gently. */
const qr = async (token: string) => {
  const res = await api<QrCheck>(`/public/qr/${token}`);
  return res.status === 200 ? res.body : undefined;
};

describe('Scenario 5: photo change after the admit card', () => {
  it('supersedes only that card at once, shows the old QR invalid within 60 s, and redraws it first', async () => {
    let mine: { headers: Record<string, string>; card: MyCard } | undefined;
    for (const c of registeredCandidates().reverse()) {
      const headers = { authorization: `Bearer ${c.token}` };
      const card = (await api<MyCard>('/me/admit-card', { headers })).body;
      if (card.status === 'READY' && card.qrToken) {
        mine = { headers, card };
        break;
      }
    }
    expect(mine, 'a candidate from Scenario 4 with a READY card').toBeDefined();
    const { headers } = mine!;
    const before = mine!.card;
    const oldToken = before.qrToken!;

    // The public check: valid, with the FR-CARD-010 fields and nothing else.
    const valid = await qr(oldToken);
    expect(valid).toMatchObject({ valid: true, status: 'VALID', cardVersion: before.version });
    expect(Object.keys(valid!).sort()).toEqual(
      ['cardVersion', 'centre', 'maskedName', 'shift', 'status', 'valid'].sort(),
    );
    expect(valid!.maskedName).toMatch(/^[A-Z]\. [A-Z]\.$/);
    expect((await qr('not-a-real-token'))!).toEqual({ valid: false, status: 'UNKNOWN' });

    // The photo cutoff is known now that the candidate has a seat.
    const application = await api<{ photoVersion: number; deadlines: { photoCutoffAt: string } }>(
      '/me/application',
      { headers },
    );
    expect(Date.parse(application.body.deadlines.photoCutoffAt)).toBeGreaterThan(Date.now());

    // A new photo: upload it, then make it the photo on record.
    const photo = png(`new photo ${randomUUID()}`);
    const slot = await api<{ uploadId: string; url: string }>('/me/uploads', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        purpose: 'PHOTO',
        contentType: 'image/png',
        bytes: photo.length,
        sha256: sha(photo),
      }),
    });
    expect(slot.status).toBe(201);
    const stored = await fetch(slot.body.url, {
      method: 'PUT',
      headers: { 'content-type': 'image/png' },
      body: photo,
    });
    expect(stored.status).toBe(200);
    const key = randomUUID();
    const started = performance.now();
    const changed = await api<{ photoVersion: number; cardReissue: string }>(
      '/me/application/photo',
      {
        method: 'PUT',
        headers: { ...headers, 'idempotency-key': key },
        body: JSON.stringify({ uploadId: slot.body.uploadId }),
      },
    );
    expect(changed.status).toBe(200);
    expect(changed.body).toMatchObject({
      photoVersion: application.body.photoVersion + 1,
      cardReissue: 'QUEUED_PRIORITY',
    });

    // FR-CARD-007: the old card is invalid in the public check within 60 seconds.
    const invalid = await waitFor(
      'the old QR to show invalid',
      async () => {
        const check = await qr(oldToken);
        return check && !check.valid ? check : undefined;
      },
      60_000,
      2_000,
    );
    const invalidAfterMs = Math.round(performance.now() - started);
    expect(invalid).toMatchObject({ status: 'SUPERSEDED', cardVersion: before.version });
    expect(invalidAfterMs).toBeLessThan(60_000);

    // Only this card is drawn again, from the priority queue.
    const after = await waitFor('the reissued card', async () => {
      const card = (await api<MyCard>('/me/admit-card', { headers })).body;
      return card.status === 'READY' && card.version === before.version! + 1 ? card : undefined;
    });
    const readyAfterMs = Math.round(performance.now() - started);
    expect(after).toMatchObject({ priority: 'PRIORITY', centre: before.centre });
    expect(after.qrToken).not.toBe(oldToken);
    expect(await qr(after.qrToken!)).toMatchObject({ valid: true, cardVersion: after.version });
    const link = await api<{ version: number }>('/me/admit-card/download', {
      method: 'POST',
      headers,
    });
    expect(link.body.version).toBe(after.version);

    // The same request again changes nothing.
    const replay = await api('/me/application/photo', {
      method: 'PUT',
      headers: { ...headers, 'idempotency-key': key },
      body: JSON.stringify({ uploadId: slot.body.uploadId }),
    });
    expect(replay.body).toEqual(changed.body);
    expect((await api<MyCard>('/me/admit-card', { headers })).body.version).toBe(after.version);
    process.stdout.write(`${JSON.stringify({ invalidAfterMs, readyAfterMs })}\n`);
  }, 150_000);
});
