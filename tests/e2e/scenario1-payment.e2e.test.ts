import { createHash, randomUUID } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
import { rememberCandidate } from './candidates.js';

/**
 * Scenario 1 through the running stack: a candidate applies, the payment gateway times out, and two success callbacks
 * arrive, the second an hour later on the platform clock. One charge, the fee PAID once, nothing to refund.
 */
const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:8080';
const PASSWORD = process.env.DEMO_PASSWORD ?? 'parikshahub-demo';
const SIM = process.env.E2E_PAYMENT_SIM_URL ?? 'http://localhost:8090';

const api = async (path: string, init: RequestInit = {}) => {
  const res = await fetch(`${BASE}/api/v1${path}`, {
    ...init,
    headers: { ...(init.body ? { 'content-type': 'application/json' } : {}), ...init.headers },
  });
  const text = await res.text();
  return {
    status: res.status,
    body: (text ? JSON.parse(text) : undefined) as Record<string, unknown>,
  };
};

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
/** A real 8x8 PNG in a colour drawn from the seed: admit cards print the photo and signature. */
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
  header[8] = 8; // bit depth
  header[9] = 2; // RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: 8 }, () => row)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
};
const pdf = (seed: string) => Buffer.from(`%PDF-1.4\n% ${seed}\n%%EOF\n`);

async function waitFor<T>(
  what: string,
  probe: () => Promise<T | undefined>,
  timeoutMs = 20_000,
): Promise<T> {
  const until = performance.now() + timeoutMs;
  while (performance.now() < until) {
    const value = await probe();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe('Scenario 1: payment timeout and a late duplicate callback', () => {
  let admin: Record<string, string>;
  const control = (path: string, body: object = {}, method = 'POST') =>
    api(`/test${path}`, { method, headers: admin, body: JSON.stringify(body) });

  afterAll(async () => {
    if (!admin) return;
    await control('/clock', { mode: 'real' }, 'PUT');
    await control('/simulators/payment/reset');
  });

  it('charges once and marks the fee PAID once', async () => {
    const adminLogin = await api('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'demo.board_admin', password: PASSWORD }),
    });
    admin = { authorization: `Bearer ${String(adminLogin.body.token)}` };
    // A fixed instant inside the application window, then real time flows from there.
    expect(
      (await control('/clock', { mode: 'offset', at: '2026-12-10T10:00:00+05:30' }, 'PUT')).status,
    ).toBe(200);
    expect((await control('/simulators/payment/reset')).status).toBe(200);

    // 1. Register and apply.
    const credentials = {
      username: `e2e.${randomUUID().slice(0, 12)}`,
      password: 'e2e-password-123',
    };
    const registered = await api('/auth/register', {
      method: 'POST',
      body: JSON.stringify(credentials),
    });
    expect(registered.status).toBe(201);
    rememberCandidate({ ...credentials, token: String(registered.body.token) });
    const me = { authorization: `Bearer ${String(registered.body.token)}` };
    const seed = randomUUID();
    const put = async (purpose: string, body: Buffer, contentType: string, docType?: string) => {
      const slot = await api('/me/uploads', {
        method: 'POST',
        headers: me,
        body: JSON.stringify({
          purpose,
          docType,
          contentType,
          bytes: body.length,
          sha256: sha(body),
        }),
      });
      expect(slot.status).toBe(201);
      const stored = await fetch(String(slot.body.url), {
        method: 'PUT',
        headers: { 'content-type': contentType },
        body,
      });
      expect(stored.status).toBe(200);
      return String(slot.body.uploadId);
    };
    const photoUploadId = await put('PHOTO', png(`photo ${seed}`), 'image/png');
    const signatureUploadId = await put('SIGNATURE', png(`signature ${seed}`), 'image/png');
    for (const docType of ['MARKS_10TH', 'PHOTO_ID']) {
      const uploadId = await put('DOCUMENT', pdf(`${docType} ${seed}`), 'application/pdf', docType);
      const attached = await api('/me/documents', {
        method: 'POST',
        headers: me,
        body: JSON.stringify({ docType, uploadId }),
      });
      expect(attached.status).toBe(201);
    }
    const submitted = await api('/me/application', {
      method: 'POST',
      headers: { ...me, 'idempotency-key': randomUUID() },
      body: JSON.stringify({
        fullName: 'Asha Rao',
        dob: '2001-04-12',
        gender: 'FEMALE',
        guardianName: 'Ravi Rao',
        mobile: '9876543210',
        photoIdType: 'AADHAAR',
        photoIdNumber: '123412341234',
        category: 'GEN',
        districtPrefs: ['D01', 'D02', 'D03'],
        postPrefs: ['P01'],
        whatsappCapable: true,
        photoUploadId,
        signatureUploadId,
      }),
    });
    expect(submitted.status).toBe(201);
    expect(submitted.body.rollNo).toMatch(/^R\d{8}$/);

    // 2. Payment learns of it from ApplicationSubmitted: ₹500 due.
    const fee = await waitFor('the fee obligation', async () => {
      const fees = (await api('/me/fees', { headers: me })).body as unknown as {
        obligationId: string;
        status: string;
      }[];
      return fees.length ? fees[0] : undefined;
    });
    expect(fee.status).toBe('DUE');

    // 3. The gateway will time out, and send two distinct success reports, held back.
    expect(
      (await control('/faults/payment', { timeout: true, duplicateCallbacks: 1 }, 'PUT')).status,
    ).toBe(200);
    const order = await api(`/me/fees/${fee.obligationId}/orders`, {
      method: 'POST',
      headers: { ...me, 'idempotency-key': randomUUID() },
    });
    expect(order.status).toBe(201);
    const orderId = String(order.body.orderId);
    expect(String(order.body.redirectUrl)).toContain(`/checkout/${orderId}`);
    // The checkout link carries the amount and its signature; the page's form posts both.
    const link = new URL(String(order.body.redirectUrl));
    expect(link.searchParams.get('amountPaise')).toBe('50000');
    const edited = await fetch(
      `${SIM}/checkout/${orderId}?amountPaise=100&sig=${link.searchParams.get('sig')}`,
    );
    expect(edited.status).toBe(400);
    expect((await fetch(`${SIM}${link.pathname}${link.search}`)).status).toBe(200);
    const paid = await fetch(`${SIM}/checkout/${orderId}/pay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amountPaise: 50_000, sig: link.searchParams.get('sig') }),
    });
    expect(paid.status).toBe(504);
    expect((await api(`/me/orders/${orderId}`, { headers: me })).body.status).toBe('PENDING');

    // 4. The first success callback arrives.
    expect((await control('/simulators/payment/release', { count: 1 })).body).toMatchObject({
      released: 1,
      held: 1,
    });
    await waitFor('the order to succeed', async () =>
      (await api(`/me/orders/${orderId}`, { headers: me })).body.status === 'SUCCESS'
        ? true
        : undefined,
    );

    // 5. An hour later: the second callback, and the status check that was due after the timeout.
    expect(
      (await control('/clock', { mode: 'offset', advanceMs: 60 * 60_000 }, 'PUT')).status,
    ).toBe(200);
    expect((await control('/simulators/payment/release')).body).toMatchObject({
      released: 1,
      held: 0,
    });

    // 6. PAID once: the application shows it, and the gateway was never asked to refund a second charge.
    await waitFor('the application to show the fee paid', async () =>
      (await api('/me/application', { headers: me })).body.feeStatus === 'PAID' ? true : undefined,
    );
    const fees = (await api('/me/fees', { headers: me })).body as unknown as { status: string }[];
    expect(fees).toEqual([expect.objectContaining({ status: 'PAID', openOrderId: null })]);
    // Give the late status check time to run; it must not change anything.
    await new Promise((r) => setTimeout(r, 3_000));
    const state = (await api('/test/simulators/payment/state', { headers: admin })).body;
    expect(state).toMatchObject({ delivered: 2, held: 0, refunds: [] });
    const again = await api(`/me/fees/${fee.obligationId}/orders`, {
      method: 'POST',
      headers: { ...me, 'idempotency-key': randomUUID() },
    });
    expect(again.body).toMatchObject({ error: { code: 'NOT_DUE' } });
  });
});
