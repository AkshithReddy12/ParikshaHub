import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { registeredCandidates } from './candidates.js';

/**
 * Scenario 4 through the running stack: the controller releases admit cards, the card worker draws one PDF for every
 * seated candidate, and a candidate downloads their own card through a short-lived link. Runs after Scenarios 1 and 2
 * (the candidate Scenario 1 paid for holds a seat from Scenario 2). Re-runnable: a second release only fills gaps.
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
  timeoutMs = 90_000,
): Promise<T> {
  const until = performance.now() + timeoutMs;
  while (performance.now() < until) {
    const value = await probe();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`timed out waiting for ${what}`);
}

interface Progress {
  examId: string;
  releasedAt: string | null;
  seated: number;
  cards: Record<string, number>;
}

interface MyCard {
  status: string;
  version?: number;
  centre?: string;
}

describe('Scenario 4: admit cards', () => {
  it('draws a card for every seated candidate, and each candidate downloads only their own', async () => {
    const controller = await login('demo.controller');
    const admin = await login('demo.board_admin');
    const release = () =>
      api<{ examId: string; releasedAt: string }>('/admin/admit-cards/release', {
        method: 'POST',
        headers: { ...controller, 'idempotency-key': randomUUID() },
        body: JSON.stringify({ examId: EXAM }),
      });

    // Only the controller releases; board administrators may watch.
    expect(
      (
        await api('/admin/admit-cards/release', {
          method: 'POST',
          headers: { ...admin, 'idempotency-key': randomUUID() },
          body: JSON.stringify({ examId: EXAM }),
        })
      ).status,
    ).toBe(403);
    const released = await release();
    expect(released.status).toBe(202);
    expect(released.body.examId).toBe(EXAM);
    // Releasing again keeps the first release time.
    expect((await release()).body.releasedAt).toBe(released.body.releasedAt);

    const progress = () =>
      api<Progress>(`/admin/admit-cards?examId=${EXAM}`, { headers: admin }).then((r) => r.body);
    const done = await waitFor('a READY card for every seated candidate', async () => {
      const p = await progress();
      return p.seated > 0 && p.cards.READY === p.seated ? p : undefined;
    });
    expect(done.cards.FAILED).toBeUndefined();

    // The candidate Scenario 1 paid for: their own card, through a link that works for a few minutes.
    let mine: { headers: Record<string, string>; card: MyCard } | undefined;
    for (const c of registeredCandidates().reverse()) {
      const headers = { authorization: `Bearer ${c.token}` };
      const card = (await api<MyCard>('/me/admit-card', { headers })).body;
      if (card.status === 'READY') {
        mine = { headers, card };
        break;
      }
    }
    expect(mine, 'a candidate from Scenario 1 with a READY card').toBeDefined();
    expect(mine!.card.version).toBe(1);
    expect(mine!.card.centre).toBeTruthy();
    const link = await api<{ url: string; version: number; expiresAt: string }>(
      '/me/admit-card/download',
      { method: 'POST', headers: mine!.headers },
    );
    expect(link.status).toBe(200);
    // Five minutes on the platform clock (a second's slack for the round trip).
    expect(Date.parse(link.body.expiresAt) - Date.now()).toBeLessThanOrEqual(301_000);
    const pdf = Buffer.from(await (await fetch(link.body.url)).arrayBuffer());
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');

    // A candidate without a seat has no card, and cannot name anyone else's.
    const fresh = await api<{ token: string }>('/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        username: `e2e.${randomUUID().slice(0, 12)}`,
        password: 'e2e-password-123',
      }),
    });
    expect(fresh.status).toBe(201);
    const stranger = { authorization: `Bearer ${fresh.body.token}` };
    expect((await api<MyCard>('/me/admit-card', { headers: stranger })).body.status).toBe(
      'NOT_ALLOCATED',
    );
    const refused = await api('/me/admit-card/download', { method: 'POST', headers: stranger });
    expect(refused.status).toBe(409);
    expect((await api('/admin/admit-cards?examId=' + EXAM, { headers: stranger })).status).toBe(
      403,
    );
  }, 150_000);
});
