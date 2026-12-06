import { randomInt, randomUUID } from 'node:crypto';
import { HubClient, drawSheet, makeBatch, sha256Hex, type Batch } from '@ph/sim-hub';
import { describe, expect, it } from 'vitest';
import { loginToken } from './login.js';

/**
 * Scenario 16 through the running stack: a hub uploads 30 sheets, one of them cut short by the scanner. That sheet is
 * quarantined, the 29 others (including every one after it) are accepted, and the controller sees an alert naming the
 * hub, batch and sheet. The hub rescans the sheet and the alert resolves. Re-runnable: new roll numbers and batch ids.
 */
const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:8080';
const PASSWORD = process.env.DEMO_PASSWORD ?? 'parikshahub-demo';
const SHEETS = 30;
const CORRUPT = 11;

interface Alert {
  id: string;
  hubId: string;
  batchId: string;
  status: string;
  openSheets: number;
  sheets: { sheetKey: string; reason: string; resolvedAt: string | null }[];
  acknowledgedBy: string | null;
}

const poll = async <T>(read: () => Promise<T>, done: (v: T) => boolean, what: string) => {
  const until = performance.now() + 60_000;
  let value = await read();
  while (!done(value)) {
    if (performance.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 300));
    value = await read();
  }
  return value;
};

describe('Scenario 16: corrupt sheet image', () => {
  it('quarantines the sheet, carries on with the batch, alerts with hub and batch, and clears on rescan', async () => {
    const hubToken = await loginToken(BASE, 'demo.hub', PASSWORD);
    const controller = {
      authorization: `Bearer ${await loginToken(BASE, 'demo.controller', PASSWORD)}`,
    };
    const hub = new HubClient(`${BASE}/api/v1`, { authorization: `Bearer ${hubToken}` });
    const clean = makeBatch({
      batchId: `E2E-Q-${randomUUID().slice(0, 8)}`,
      count: SHEETS,
      firstRoll: randomInt(100_000_000, 900_000_000),
    });
    const bad = clean.sheets[CORRUPT]!;
    const cut = bad.bytes.subarray(0, 1_500);
    const batch: Batch = {
      ...clean,
      sheets: clean.sheets.map((s, i) =>
        i === CORRUPT ? { ...s, bytes: cut, sha256: sha256Hex(cut) } : s,
      ),
    };
    const started = performance.now();
    const uploaded = await hub.upload(batch);
    expect(uploaded.statuses).toEqual({ 201: SHEETS });

    // Every sheet is read once: the corrupt one is set aside, the rest are accepted.
    const session = await poll(
      async () => (await hub.session(uploaded.session.sessionId)).body,
      (s) => (s.counts.ACCEPTED ?? 0) + (s.counts.QUARANTINED ?? 0) === SHEETS,
      'the batch to be ingested',
    );
    expect(session.counts).toEqual({ ACCEPTED: SHEETS - 1, QUARANTINED: 1 });
    expect(session).toMatchObject({
      complete: false,
      problems: [{ sheetKey: bad.sheetKey, problem: 'QUARANTINED' }],
    });
    const ingestedMs = Math.round(performance.now() - started);

    // The controller's alert names the hub, the batch and the sheet.
    const alertsFor = async (batchId: string) => {
      const res = await fetch(`${BASE}/api/v1/admin/alerts?batchId=${batchId}`, {
        headers: controller,
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { items: Alert[] }).items;
    };
    const [alert] = await poll(
      () => alertsFor(batch.batchId),
      (a) => a.length > 0,
      'the alert',
    );
    const alertedMs = Math.round(performance.now() - started);
    expect(alert).toMatchObject({ batchId: batch.batchId, status: 'OPEN', openSheets: 1 });
    expect(alert!.hubId).toMatch(/\S/);
    expect(alert!.sheets).toEqual([
      expect.objectContaining({
        sheetKey: bad.sheetKey,
        reason: expect.stringMatching(/^UNDECODABLE/) as unknown,
        resolvedAt: null,
      }),
    ]);
    // Hubs cannot see alerts; the controller acknowledges it.
    const asHub = await fetch(`${BASE}/api/v1/admin/alerts`, {
      headers: { authorization: `Bearer ${hubToken}` },
    });
    expect(asHub.status).toBe(403);
    const acked = await fetch(`${BASE}/api/v1/admin/alerts/${alert!.id}/ack`, {
      method: 'POST',
      headers: controller,
    });
    expect(acked.status).toBe(200);
    expect(((await acked.json()) as Alert).acknowledgedBy).not.toBeNull();

    // The hub rescans the sheet in a new batch: accepted, the first batch complete, the alert resolved.
    const rescanned = drawSheet({
      examId: clean.examId,
      shiftId: clean.shiftId,
      rollNo: bad.rollNo,
      serial: bad.serial,
      responses: bad.responses,
      scan: 2,
    });
    const rescan: Batch = {
      ...clean,
      batchId: `${clean.batchId}-R`,
      sheets: [{ ...bad, bytes: rescanned, sha256: sha256Hex(rescanned) }],
    };
    expect((await hub.upload(rescan)).statuses).toEqual({ 201: 1 });
    const [resolved] = await poll(
      () => alertsFor(batch.batchId),
      (a) => a[0]?.status === 'RESOLVED',
      'the alert to resolve',
    );
    expect(resolved).toMatchObject({ openSheets: 0 });
    expect((await hub.session(uploaded.session.sessionId)).body).toMatchObject({
      complete: true,
      acceptedCount: SHEETS,
      problems: [],
    });
    expect(await alertsFor(rescan.batchId)).toEqual([]);
    process.stdout.write(
      `${JSON.stringify({ sheets: SHEETS, corrupt: 1, ingestedMs, alertedMs })}\n`,
    );
  });
});
