import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { registeredCandidates } from './candidates.js';
import { loginToken } from './login.js';

/**
 * Scenario 3 through the running stack, at the stack's sample size: a centre-shift holding a candidate whose admit card
 * is READY (from Scenarios 4 and 5) is cancelled. Allocation queues a relocation run by itself; it moves exactly the
 * candidates seated there and nobody else; after the controller approves it, their old cards are invalid in the
 * public QR check, their new cards are READY, and each moved candidate has exactly one notification. Runs after the
 * other scenarios (vitest.config.ts) because it takes a seat away.
 */
const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:8080';
const PASSWORD = process.env.DEMO_PASSWORD ?? 'parikshahub-demo';
const EXAM = 'EXAM-2026';

const api = async <T = Record<string, unknown>>(path: string, init: RequestInit = {}) => {
  const res = await fetch(`${BASE}/api/v1${path}`, {
    ...init,
    headers: { ...(init.body ? { 'content-type': 'application/json' } : {}), ...init.headers },
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
};

async function waitFor<T>(
  what: string,
  probe: () => Promise<T | undefined>,
  timeoutMs = 90_000,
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
  centre?: string;
  shift?: string;
  priority?: string;
  qrToken?: string;
}

interface Run {
  runId: string;
  type: string;
  status: string;
  algorithmVersion: string;
  total: number | null;
  allocated: number | null;
  exceptions: number | null;
  published: boolean;
}

interface Seats {
  centreShiftId: string;
  status: string;
  used: { general: number; groundFloor: number; scribe: number };
}

interface Change {
  candidateId: string;
  allocationVersion: number;
  from: { centreShiftId: string } | null;
  to: { centreShiftId: string; seatKind: string } | null;
}

const qr = async (token: string) => {
  const res = await api<{ valid: boolean; status: string; cardVersion?: number }>(
    `/public/qr/${token}`,
  );
  return res.status === 200 ? res.body : undefined;
};

describe('Scenario 3: a centre cancelled three days before the exam', () => {
  it('moves exactly its candidates, invalidates their old cards, draws new ones and notifies each once', async () => {
    const controller = {
      authorization: `Bearer ${await loginToken(BASE, 'demo.controller', PASSWORD)}`,
    };
    const admin = {
      authorization: `Bearer ${await loginToken(BASE, 'demo.board_admin', PASSWORD)}`,
    };

    // Every registered candidate's card now; the newest with a READY card names the centre-shift to cancel.
    const cards = [];
    for (const c of registeredCandidates()) {
      const headers = { authorization: `Bearer ${c.token}` };
      cards.push({ headers, card: (await api<MyCard>('/me/admit-card', { headers })).body });
    }
    const mine = [...cards].reverse().find((c) => c.card.status === 'READY' && c.card.qrToken);
    expect(mine, 'a candidate with a READY card from Scenario 4').toBeDefined();
    const centres = await api<{ code: string; name: string }[]>('/admin/catalog/centres', {
      headers: admin,
    });
    const centre = centres.body.find((c) => c.name === mine!.card.centre)!;
    expect(centre).toBeDefined();
    const target = `${centre.code}:${mine!.card.shift}`;
    const sameSeat = (c: MyCard) =>
      c.status === 'READY' && c.centre === mine!.card.centre && c.shift === mine!.card.shift;
    const moving = cards.filter((c) => sameSeat(c.card));
    const staying = cards.filter((c) => c.card.status === 'READY' && !sameSeat(c.card));

    const seats = async () =>
      (await api<Seats[]>(`/admin/allocation/seats?examId=${EXAM}`, { headers: controller })).body;
    const runs = async () =>
      (await api<Run[]>(`/admin/allocation/runs?examId=${EXAM}`, { headers: controller })).body;
    const seatsBefore = await seats();
    const seatedThere = seatsBefore.find((s) => s.centreShiftId === target)!;
    const movers = seatedThere.used.general + seatedThere.used.groundFloor;
    expect(movers).toBeGreaterThanOrEqual(moving.length);
    const runsBefore = new Set((await runs()).map((r) => r.runId));

    // The board administrator cancels the shift; the controller cannot.
    const cancel = (headers: Record<string, string>) =>
      api<{ cancelled: string[]; alreadyCancelled: string[] }>(
        `/admin/centres/${centre.code}/cancel`,
        {
          method: 'POST',
          headers: { ...headers, 'idempotency-key': randomUUID() },
          body: JSON.stringify({ shiftIds: [mine!.card.shift], reason: 'Venue unavailable (e2e)' }),
        },
      );
    expect((await cancel(controller)).status).toBe(403);
    const started = performance.now();
    const cancelled = await cancel(admin);
    expect(cancelled.status).toBe(202);
    expect(cancelled.body.cancelled).toEqual([target]);

    // Allocation queues the relocation run by itself; it computes the move for exactly the seated candidates.
    const run = await waitFor('the relocation run to compute', async () => {
      const r = (await runs()).find(
        (x) => !runsBefore.has(x.runId) && x.algorithmVersion === 'relocate-1',
      );
      return r?.status === 'COMPUTED' ? r : undefined;
    });
    const computedAfterMs = Math.round(performance.now() - started);
    expect(run.total).toBe(movers);
    const changes = (
      await api<{ items: Change[] }>(`/admin/allocation/runs/${run.runId}/changes`, {
        headers: controller,
      })
    ).body.items;
    expect(changes).toHaveLength(movers);
    expect(changes.every((c) => c.from?.centreShiftId === target)).toBe(true);
    expect(changes.every((c) => c.to === null || c.to.centreShiftId !== target)).toBe(true);
    // Cancelling again changes nothing and queues nothing.
    expect((await cancel(admin)).body).toMatchObject({ cancelled: [], alreadyCancelled: [target] });

    const approved = await api<Run>(`/admin/allocation/runs/${run.runId}/approve`, {
      method: 'POST',
      headers: { ...controller, 'idempotency-key': randomUUID() },
    });
    expect(approved.status).toBe(200);
    await waitFor('the moves to be published', async () =>
      (await runs()).find((r) => r.runId === run.runId)?.published ? true : undefined,
    );

    // No other seat changed: the counters differ only by the moved candidates.
    const seatsAfter = await seats();
    const arrived = new Map<string, number>();
    for (const c of changes) {
      if (c.to) arrived.set(c.to.centreShiftId, (arrived.get(c.to.centreShiftId) ?? 0) + 1);
    }
    for (const s of seatsAfter) {
      const was = seatsBefore.find((b) => b.centreShiftId === s.centreShiftId)!;
      const used = s.used.general + s.used.groundFloor;
      const usedBefore = was.used.general + was.used.groundFloor;
      if (s.centreShiftId === target) {
        expect(s.status).toBe('CANCELLED');
        expect(used).toBe(0);
      } else {
        expect(used - usedBefore, s.centreShiftId).toBe(arrived.get(s.centreShiftId) ?? 0);
      }
    }
    expect((await runs()).filter((r) => !runsBefore.has(r.runId))).toHaveLength(1);

    // The moved candidates' old cards are invalid in the public check; their new cards are READY, drawn first.
    for (const m of moving) {
      const invalid = await waitFor(
        'an old QR to show invalid',
        async () => {
          const check = await qr(m.card.qrToken!);
          return check && !check.valid ? check : undefined;
        },
        60_000,
        2_000,
      );
      expect(invalid.cardVersion).toBe(m.card.version);
      const fresh = await waitFor('a new card', async () => {
        const card = (await api<MyCard>('/me/admit-card', { headers: m.headers })).body;
        return card.status === 'READY' && card.version === m.card.version! + 1 ? card : undefined;
      });
      expect(fresh.priority).toBe('PRIORITY');
      expect(`${fresh.centre}:${fresh.shift}`).not.toBe(`${m.card.centre}:${m.card.shift}`);
      expect(await qr(fresh.qrToken!)).toMatchObject({ valid: true, cardVersion: fresh.version });
    }
    const readyAfterMs = Math.round(performance.now() - started);
    // Everyone else keeps their card and their QR.
    for (const s of staying) {
      const card = (await api<MyCard>('/me/admit-card', { headers: s.headers })).body;
      expect(card).toMatchObject({ status: 'READY', version: s.card.version });
    }

    // Exactly one notification for each moved candidate, for their new allocation version.
    for (const c of changes) {
      const notes = await waitFor('a notification', async () => {
        const res = await api<{ items: { type: string; sourceVersion: string }[] }>(
          `/admin/notifications?candidateId=${c.candidateId}`,
          { headers: controller },
        );
        return res.body.items.length > 0 ? res.body.items : undefined;
      });
      expect(notes).toEqual([
        expect.objectContaining({
          type: c.to ? 'SEAT_CHANGED' : 'SEAT_WITHDRAWN',
          sourceVersion: String(c.allocationVersion),
        }),
      ]);
    }
    process.stdout.write(
      `${JSON.stringify({ moved: movers, computedAfterMs, readyAfterMs, relocated: run.allocated, exceptions: run.exceptions })}\n`,
    );
  }, 240_000);
});
