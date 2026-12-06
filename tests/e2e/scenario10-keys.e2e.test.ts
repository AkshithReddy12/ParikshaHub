import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { HubClient, makeBatch, prng } from '@ph/sim-hub';
import { describe, expect, it } from 'vitest';
import { loginToken } from './login.js';

/**
 * Scenario 10 through the running stack: a hub uploads three shifts of a new exam (6 sheets each), the controller
 * publishes provisional keys for all three, then revises one shift (3 answers changed, 1 question dropped). The
 * scoring worker re-scores that shift once, normalisation is recomputed, and a roll number's explanation lists the 4
 * questions. Re-runnable: each run uses a new exam id.
 */
const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:8080';
const PASSWORD = process.env.DEMO_PASSWORD ?? 'parikshahub-demo';
const SHIFTS = ['S1', 'S2', 'S3'];
const PER_SHIFT = 6;
const OPTIONS = ['A', 'B', 'C', 'D'];

const api = async <T = Record<string, unknown>>(
  path: string,
  headers: Record<string, string>,
  body?: unknown,
) => {
  const res = await fetch(`${BASE}/api/v1${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...headers,
      ...(body === undefined
        ? {}
        : { 'content-type': 'application/json', 'idempotency-key': randomUUID() }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as T };
};

async function waitFor<T>(what: string, probe: () => Promise<T | undefined>): Promise<T> {
  const until = performance.now() + 60_000;
  while (performance.now() < until) {
    const value = await probe();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`timed out waiting for ${what}`);
}

interface Progress {
  sheets: { shiftId: string; state: string; n: number }[];
  runs: { shiftId: string; keyVersion: number; status: string; sheetCount: number | null }[];
  sagas: { sagaId: string; state: string; outcome: { number?: number } | null }[];
  normalisation: { number: number; keyVersions: Record<string, string>; resultHash: string } | null;
}

describe('Scenario 10: revised answer key', () => {
  it('re-scores the revised shift once, recomputes normalisation and explains the change', async () => {
    const exam = `E2E${randomBytes(3).toString('hex')}`;
    const hubToken = await loginToken(BASE, 'demo.hub', PASSWORD);
    const hub = new HubClient(`${BASE}/api/v1`, { authorization: `Bearer ${hubToken}` });
    const controller = {
      authorization: `Bearer ${await loginToken(BASE, 'demo.controller', PASSWORD)}`,
    };
    const firstRoll = randomInt(100_000_000, 800_000_000);
    const rolls: Record<string, string[]> = {};
    for (const [i, shiftId] of SHIFTS.entries()) {
      const batch = makeBatch({
        batchId: `${exam}-${shiftId}`,
        examId: exam,
        shiftId,
        count: PER_SHIFT,
        firstRoll: firstRoll + i * 1_000,
        seed: i + 1,
      });
      rolls[shiftId] = batch.sheets.map((s) => s.rollNo);
      expect((await hub.upload(batch)).session.status).toBe('COMMITTED');
    }
    const progress = async () =>
      (await api<Progress>(`/admin/scoring?examId=${exam}`, controller)).body;
    // Ingested by the scanning worker, then projected by evaluation.
    await waitFor('every sheet in evaluation', async () => {
      const p = await progress();
      return p.sheets.reduce((n, s) => n + s.n, 0) === SHIFTS.length * PER_SHIFT ? p : undefined;
    });

    const next = prng(randomInt(1, 1_000_000));
    const key = SHIFTS.map(() =>
      Array.from({ length: 150 }, (_v, q) => ({
        qNo: q + 1,
        accepted: [OPTIONS[Math.floor(next() * 4)]!],
        dropped: false,
      })),
    );
    const provisional = await api<{ sagaId: string }>('/admin/answer-keys', controller, {
      examId: exam,
      status: 'PROVISIONAL',
      reason: 'Provisional key',
      shifts: SHIFTS.map((shiftId, i) => ({ shiftId, questions: key[i] })),
    });
    expect(provisional.status).toBe(201);
    const sagaDone = (sagaId: string) =>
      waitFor(`saga ${sagaId}`, async () => {
        const p = await progress();
        return p.sagas.find((s) => s.sagaId === sagaId && s.state === 'DONE') ? p : undefined;
      });
    const first = await sagaDone(provisional.body.sagaId);
    expect(first.normalisation?.number).toBe(1);

    const revisedS1 = key[0]!.map((q) => {
      if ([5, 10, 15].includes(q.qNo)) {
        return { ...q, accepted: [OPTIONS[(OPTIONS.indexOf(q.accepted[0]!) + 1) % 4]!] };
      }
      return q.qNo === 20 ? { qNo: 20, accepted: [], dropped: true } : q;
    });
    const revised = await api<{ sagaId: string; versions: { changedQuestions: number[] }[] }>(
      '/admin/answer-keys',
      controller,
      {
        examId: exam,
        status: 'REVISED',
        reason: 'Q5, Q10, Q15 changed; Q20 dropped',
        shifts: [{ shiftId: 'S1', questions: revisedS1 }],
      },
    );
    expect(revised.status).toBe(201);
    expect(revised.body.versions[0]!.changedQuestions).toEqual([5, 10, 15, 20]);
    const second = await sagaDone(revised.body.sagaId);

    // S1 re-scored once against version 2; S2 and S3 scored once, against version 1.
    expect(
      second.runs.map((r) => [r.shiftId, r.keyVersion, r.status, r.sheetCount]).sort(),
    ).toEqual(
      [
        ['S1', 1, 'COMPLETED', PER_SHIFT],
        ['S1', 2, 'COMPLETED', PER_SHIFT],
        ['S2', 1, 'COMPLETED', PER_SHIFT],
        ['S3', 1, 'COMPLETED', PER_SHIFT],
      ].sort(),
    );
    expect(second.normalisation?.number).toBe(2);
    expect(second.normalisation?.keyVersions.S1).not.toBe(first.normalisation?.keyVersions.S1);
    expect(second.normalisation?.keyVersions.S2).toBe(first.normalisation?.keyVersions.S2);

    const explained = await api<{
      revisions: { questions: { q: number }[]; raw: { change: string } }[];
      normalised: { normalisationVersion: number; change?: string }[];
    }>(`/admin/marks?examId=${exam}&rollNo=${rolls.S1![0]}`, controller);
    expect(explained.status).toBe(200);
    expect(explained.body.revisions).toHaveLength(1);
    expect(explained.body.revisions[0]!.questions.map((q) => q.q)).toEqual([5, 10, 15, 20]);
    expect(explained.body.normalised.map((n) => n.normalisationVersion)).toEqual([1, 2]);
    expect(explained.body.normalised[1]!.change).toBeDefined();

    // Answer keys are the controller's to publish; a hub may not even read them.
    expect(
      (await api(`/admin/answer-keys?examId=${exam}`, { authorization: `Bearer ${hubToken}` }))
        .status,
    ).toBe(403);
  });
});
