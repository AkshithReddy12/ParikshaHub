import { describe, expect, it } from 'vitest';

const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:8080';
const PASSWORD = process.env.DEMO_PASSWORD ?? 'parikshahub-demo';
const TRACE_ID = crypto.randomUUID().replaceAll('-', '');

interface ErrorBody {
  error: { code: string; traceId: string };
}
interface EchoView {
  id: string;
  message: string;
  traceId: string;
  processedAt: string | null;
  processedTraceId: string | null;
}

const api = (path: string, init: RequestInit = {}) =>
  fetch(`${BASE}/api/v1${path}`, {
    ...init,
    headers: { ...(init.body ? { 'content-type': 'application/json' } : {}), ...init.headers },
  });

async function login(username: string): Promise<string> {
  const res = await api('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username, password: PASSWORD }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

describe('the running stack', () => {
  it('reports healthy', async () => {
    expect((await fetch(`${BASE}/readyz`)).status).toBe(200);
  });

  it('carries one request from the gateway through the database, outbox and broker to the consumer, under one trace', async () => {
    const auth = { authorization: `Bearer ${await login('demo.candidate')}` };
    const created = await api('/echo', {
      method: 'POST',
      headers: { ...auth, traceparent: `00-${TRACE_ID}-00f067aa0ba902b7-01` },
      body: JSON.stringify({ message: 'end to end' }),
    });
    expect(created.status).toBe(201);
    expect(created.headers.get('x-trace-id')).toBe(TRACE_ID);
    const { id } = (await created.json()) as { id: string };

    let view: EchoView | undefined;
    for (let i = 0; i < 100 && !view?.processedAt; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      const res = await api(`/echo/${id}`, { headers: auth });
      expect(res.status).toBe(200);
      view = (await res.json()) as EchoView;
    }
    expect(view).toMatchObject({
      id,
      message: 'end to end',
      traceId: TRACE_ID,
      processedTraceId: TRACE_ID,
    });
    expect(view?.processedAt).not.toBeNull();

    // Another user cannot see it.
    const other = { authorization: `Bearer ${await login('demo.helpdesk')}` };
    expect((await api(`/echo/${id}`, { headers: other })).status).toBe(404);
  });

  it('refuses calls without a session, and test control to anyone but the board admin', async () => {
    const anonymous = await api('/echo', {
      method: 'POST',
      body: JSON.stringify({ message: 'x' }),
    });
    expect(anonymous.status).toBe(401);
    const body = (await anonymous.json()) as ErrorBody;
    expect(body.error.code).toBe('UNAUTHORIZED');
    expect(body.error.traceId).toMatch(/^[0-9a-f]{32}$/);

    const candidate = { authorization: `Bearer ${await login('demo.candidate')}` };
    expect((await api('/test/clock', { headers: candidate })).status).toBe(403);
    const admin = { authorization: `Bearer ${await login('demo.board_admin')}` };
    const clock = await api('/test/clock', { headers: admin });
    expect(clock.status).toBe(200);
    expect(await clock.json()).toMatchObject({ mode: expect.any(String) as unknown });
  });

  it('ends a session on logout', async () => {
    const auth = { authorization: `Bearer ${await login('demo.finance')}` };
    expect((await api('/auth/logout', { method: 'POST', headers: auth })).status).toBe(204);
    expect(
      (await api('/echo/00000000-0000-4000-8000-000000000000', { headers: auth })).status,
    ).toBe(401);
  });
});
