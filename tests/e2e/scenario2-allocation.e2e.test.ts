import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';

/**
 * Scenario 2 through the running stack: the catalog's 450 demo centres reach allocation as events; the controller
 * runs the base allocation, approves it, resolves the exceptions with a resolution run, and a verifyOnly run
 * recomputes the same result hash. Re-runnable on the same stack: an existing base run is approved or verified instead
 * of requested again.
 */
const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:8080';
const PASSWORD = process.env.DEMO_PASSWORD ?? 'parikshahub-demo';
const EXAM = 'EXAM-2026';

interface Run {
  runId: string;
  type: string;
  parentRunId: string | null;
  status: string;
  verifyOf: string | null;
  resultHash: string | null;
  snapshotHash: string | null;
  total: number | null;
  written: number;
  allocated: number | null;
  exceptions: number | null;
  published: boolean;
}

const api = async <T = Record<string, unknown>>(path: string, init: RequestInit = {}) => {
  const res = await fetch(`${BASE}/api/v1${path}`, {
    ...init,
    headers: { ...(init.body ? { 'content-type': 'application/json' } : {}), ...init.headers },
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
};

const login = async (username: string) => {
  const res = await api<{ token: string }>('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username, password: PASSWORD }),
  });
  expect(res.status).toBe(200);
  return { authorization: `Bearer ${res.body.token}` };
};

async function waitFor<T>(
  what: string,
  probe: () => Promise<T | undefined>,
  timeoutMs = 60_000,
): Promise<T> {
  const until = performance.now() + timeoutMs;
  while (performance.now() < until) {
    const value = await probe();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe('Scenario 2: base allocation run', () => {
  it('allocates within capacity, sends seats only after approval, and recomputes the same result', async () => {
    const admin = await login('demo.board_admin');
    const controller = await login('demo.controller');

    const centres = await api<
      { code: string; shifts: { groundFloorSeats: number; scribeSlots: number }[] }[]
    >('/admin/catalog/centres?district=D01', { headers: admin });
    expect(centres.status).toBe(200);
    expect(centres.body).toHaveLength(15);
    expect(centres.body[0]!.shifts).toHaveLength(3);
    expect((await api('/admin/catalog/centres', { headers: controller })).status).toBe(403);

    type Seat = {
      capacity: { general: number; groundFloor: number; scribe: number };
      used: {
        general: number;
        groundFloor: number;
        scribe: number;
        releasedGroundFloorToGeneral: number;
      };
    };
    const seats = () =>
      api<Seat[]>(`/admin/allocation/seats?examId=${EXAM}`, { headers: controller });
    await waitFor('the catalog to reach allocation', async () =>
      (await seats()).body.length === 1_350 ? true : undefined,
    );

    const runs = async () =>
      (await api<Run[]>(`/admin/allocation/runs?examId=${EXAM}`, { headers: controller })).body;
    const run = async (id: string) =>
      (await api<Run>(`/admin/allocation/runs/${id}`, { headers: controller })).body;
    const request = (verifyOnly: boolean, resolveExceptions = false) =>
      api<Run>('/admin/allocation/runs', {
        method: 'POST',
        headers: { ...controller, 'idempotency-key': randomUUID() },
        body: JSON.stringify({ examId: EXAM, verifyOnly, resolveExceptions }),
      });
    const approve = (id: string) =>
      api<Run>(`/admin/allocation/runs/${id}/approve`, {
        method: 'POST',
        headers: { ...controller, 'idempotency-key': randomUUID() },
      });
    const settled = (id: string) =>
      waitFor(`run ${id}`, async () => {
        const r = await run(id);
        return ['COMPUTED', 'FINALISED', 'FAILED'].includes(r.status) ? r : undefined;
      });

    let base = (await runs()).find(
      (r) => r.type === 'BASE' && !r.verifyOf && r.status !== 'FAILED',
    );
    if (!base) {
      const queued = await request(false);
      expect(queued.status).toBe(202);
      base = await settled(queued.body.runId);
    } else if (base.status !== 'FINALISED') {
      base = await settled(base.runId);
    }
    expect(['COMPUTED', 'FINALISED']).toContain(base.status);
    expect(base.written).toBe(base.total);
    expect(base.allocated! + base.exceptions!).toBe(base.total);
    // A second base run is refused (FR-ALLOC-007).
    expect((await request(false)).status).toBe(409);

    if (base.status === 'COMPUTED') {
      expect((await approve(base.runId)).body.status).toBe('FINALISED');
    }
    await waitFor('AllocationChanged for every seat', async () =>
      (await run(base.runId)).published ? true : undefined,
    );

    // FR-ALLOC-009: a resolution run seats the exceptions in the nearest free seats (or a leftover one finishes).
    const open = (await runs()).find(
      (r) =>
        r.type === 'DELTA' && !r.verifyOf && ['QUEUED', 'RUNNING', 'COMPUTED'].includes(r.status),
    );
    let delta: Run;
    if (open) {
      delta = await settled(open.runId);
    } else {
      const queued = await request(false, true);
      expect(queued.status).toBe(202);
      expect(queued.body).toMatchObject({ type: 'DELTA', parentRunId: base.runId });
      delta = await settled(queued.body.runId);
    }
    expect(delta.status).toBe('COMPUTED');
    expect(delta.exceptions).toBe(0);
    expect((await approve(delta.runId)).body.status).toBe('FINALISED');
    await waitFor('AllocationChanged for every resolved seat', async () =>
      (await run(delta.runId)).published ? true : undefined,
    );
    const exceptions = await api<{ items: unknown[] }>(
      `/admin/allocation/exceptions?examId=${EXAM}`,
      { headers: controller },
    );
    expect(exceptions.body.items).toEqual([]);

    // Invariant 2 as the controller sees it.
    for (const s of (await seats()).body) {
      expect(s.used.scribe).toBeLessThanOrEqual(s.capacity.scribe);
      expect(s.used.groundFloor + s.used.releasedGroundFloorToGeneral).toBeLessThanOrEqual(
        s.capacity.groundFloor,
      );
      expect(s.used.general).toBeLessThanOrEqual(
        s.capacity.general + s.used.releasedGroundFloorToGeneral,
      );
    }

    // Invariant 3: the same snapshot gives the same result.
    const verify = await request(true);
    expect(verify.status).toBe(202);
    const checked = await settled(verify.body.runId);
    expect(checked.status).toBe('COMPUTED');
    expect(checked.verifyOf).toBe(base.runId);
    expect(checked.resultHash).toBe((await run(base.runId)).resultHash);
    expect(checked.snapshotHash).toBe((await run(base.runId)).snapshotHash);
  }, 120_000);
});
