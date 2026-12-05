import { randomUUID } from 'node:crypto';
import { signIdentity, systemClock } from '@ph/platform';
import { connectBroker, deadLetterQueueName, retryQueueName } from '@ph/platform/events';
import { createTestDatabase, type TestDatabase } from '@ph/platform/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { start } from './start.js';

const SECRET = 'internal-secret-for-tests';
const PORT = 3901;
const BASE = `http://127.0.0.1:${PORT}`;
const AMQP_URL = process.env.TEST_AMQP_URL ?? 'amqp://ph:ph_local_only@localhost:5672';
const QUEUE = `echo.test.${randomUUID()}`;
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';

const headers = (userId: string) => ({
  'content-type': 'application/json',
  traceparent: `00-${TRACE_ID}-00f067aa0ba902b7-01`,
  ...signIdentity({ userId, role: 'CANDIDATE', candidateId: randomUUID() }, SECRET, systemClock),
});

interface EchoView {
  id: string;
  traceId: string;
  processedAt: string | null;
  processedTraceId: string | null;
}

describe('echo service (needs Postgres, Redis and RabbitMQ)', () => {
  let testDb: TestDatabase;
  let stop: () => Promise<void>;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    const component = await start({
      REDIS_URL: 'redis://localhost:6379',
      AMQP_URL,
      DATABASE_URL_ECHO: testDb.url,
      INTERNAL_IDENTITY_SECRET: SECRET,
      PORT: String(PORT),
      LOG_LEVEL: 'silent',
      ECHO_QUEUE: QUEUE,
    });
    stop = () => component.stop();
  });

  afterAll(async () => {
    await stop?.();
    const broker = await connectBroker({ url: AMQP_URL, name: 'echo-test-cleanup' });
    for (const name of [
      QUEUE,
      deadLetterQueueName(QUEUE),
      ...[1, 2, 3].map((n) => retryQueueName(QUEUE, n)),
    ]) {
      await broker.channel.deleteQueue(name).catch(() => undefined);
    }
    await broker.close();
    await testDb?.drop();
  });

  it('records an echo, publishes through the outbox, and the consumer marks it with the same trace', async () => {
    const owner = randomUUID();
    const created = await fetch(`${BASE}/echo`, {
      method: 'POST',
      headers: headers(owner),
      body: JSON.stringify({ message: 'hello' }),
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };

    let view: EchoView | undefined;
    for (let i = 0; i < 50 && !view?.processedAt; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      view = (await (
        await fetch(`${BASE}/echo/${id}`, { headers: headers(owner) })
      ).json()) as EchoView;
    }
    expect(view).toMatchObject({ id, traceId: TRACE_ID, processedTraceId: TRACE_ID });
    expect(view?.processedAt).not.toBeNull();
  });

  it('hides another user’s echo and refuses unsigned calls', async () => {
    const created = await fetch(`${BASE}/echo`, {
      method: 'POST',
      headers: headers(randomUUID()),
      body: JSON.stringify({ message: 'mine' }),
    });
    const { id } = (await created.json()) as { id: string };
    expect((await fetch(`${BASE}/echo/${id}`, { headers: headers(randomUUID()) })).status).toBe(
      404,
    );
    expect((await fetch(`${BASE}/echo/${id}`)).status).toBe(401);
    const bad = await fetch(`${BASE}/echo`, {
      method: 'POST',
      headers: headers(randomUUID()),
      body: JSON.stringify({ message: '' }),
    });
    expect(bad.status).toBe(422);
  });
});
