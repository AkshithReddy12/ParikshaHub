import { randomInt, randomUUID } from 'node:crypto';
import { HubClient, UploadCut, makeBatch } from '@ph/sim-hub';
import { describe, expect, it } from 'vitest';
import { loginToken } from './login.js';

/**
 * Scenario 7 through the running stack: a hub's upload breaks and resumes, then the batch is sent twice (same batch
 * id, then a new one). Sheets = manifest, no duplicates, every sheet ingested once. Re-runnable: each run uses new
 * roll numbers and batch ids.
 */
const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:8080';
const PASSWORD = process.env.DEMO_PASSWORD ?? 'parikshahub-demo';
const SHEETS = 20;

describe('Scenario 7: resumable answer-sheet upload', () => {
  it('resumes a broken upload and ignores a batch sent twice', async () => {
    const token = await loginToken(BASE, 'demo.hub', PASSWORD);
    const hub = new HubClient(`${BASE}/api/v1`, { authorization: `Bearer ${token}` });
    const batch = makeBatch({
      batchId: `E2E-${randomUUID().slice(0, 8)}`,
      count: SHEETS,
      firstRoll: randomInt(100_000_000, 900_000_000),
      unreadable: [4],
    });

    await expect(hub.upload(batch, { cutAfter: 8 })).rejects.toThrow(UploadCut);
    const resumed = await hub.upload(batch);
    expect(resumed.statuses).toEqual({ 201: SHEETS - 8 });
    expect(resumed.session).toMatchObject({
      status: 'COMMITTED',
      manifestCount: SHEETS,
      missing: [],
    });

    // The same batch again: nothing missing, nothing sent. Under a new batch id: every sheet a duplicate.
    expect((await hub.upload(batch)).statuses).toEqual({});
    const copy = await hub.upload({ ...batch, batchId: `${batch.batchId}-again` });
    expect(copy.statuses).toEqual({ 200: SHEETS });
    expect(copy.session.counts).toEqual({ DUPLICATE: SHEETS });

    // The ingest worker reads every sheet once; the one without recognition data is kept, not quarantined.
    const until = performance.now() + 60_000;
    let session = resumed.session;
    while (performance.now() < until) {
      session = (await hub.session(session.sessionId)).body;
      if ((session.counts.ACCEPTED ?? 0) === SHEETS) break;
      await new Promise((r) => setTimeout(r, 300));
    }
    expect(session.counts).toEqual({ ACCEPTED: SHEETS });
    expect(session).toMatchObject({ complete: true, problems: [] });
    // The copy follows the sheets it duplicated.
    expect((await hub.session(copy.session.sessionId)).body).toMatchObject({
      complete: true,
      acceptedCount: SHEETS,
    });

    // Hubs only: another role is refused at the gateway.
    const candidate = await fetch(`${BASE}/api/v1/hub/sessions/${session.sessionId}`);
    expect(candidate.status).toBe(401);
  });
});
