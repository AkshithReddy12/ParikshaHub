import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  ManualClock,
  closeServer,
  createDatabase,
  createLogger,
  listen,
  runMigrations,
  runPlatformMigrations,
  signIdentity,
  signWebhook,
  type Database,
} from '@ph/platform';
import {
  Outbox,
  Scheduler,
  outbox,
  scheduledJob,
  type Envelope,
  type Handler,
} from '@ph/platform/events';
import { closeInjected, createTestDatabase, inject, type TestDatabase } from '@ph/platform/testing';
import { buildSimulator, type Simulator } from '@ph/sim-payment-gateway';
import { and, eq, sql } from 'drizzle-orm';
import type { Express } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_QUERY_ATTEMPTS,
  REFUND_LADDER_MS,
  buildPayment,
  createObligation,
  queryOrderStatus,
  reconcileRefund,
} from './app.js';
import { HttpPaymentGateway } from './gateway-client.js';
import { Ledger } from './ledger.js';
import {
  feeObligation,
  gatewayEvent,
  ledgerEntry,
  paymentOrder,
  refund,
  tables,
} from './schema.js';

const SECRET = 'internal-secret-for-tests';
const CALLBACK_SECRET = 'payment-callback-secret';
const logger = createLogger({ service: 'payment-test', level: 'silent' });
const settings = {
  examFeePaise: 50_000,
  waiverCategories: ['SC', 'ST'],
  orderTtlMs: 30 * 60_000,
  statusCheckAfterMs: 2 * 60_000,
  gatewayPublicUrl: 'http://gateway.test',
};

describe('payment (needs the Postgres container)', () => {
  let testDb: TestDatabase;
  let database: Database<typeof tables>;
  let payment: Express;
  let paymentServer: Server;
  let simServer: Server;
  let sim: Simulator;
  let simUrl: string;
  let ledger: Ledger;
  let scheduler: Scheduler;
  const clock = new ManualClock('2026-12-05T10:00:00Z');
  const out = new Outbox({ producer: 'payment', clock });

  const run = (handler: Handler, envelope: Partial<Envelope>) =>
    database.db.transaction((tx) => handler(envelope as Envelope, { tx, attempt: 1, gap: false }));

  /** A candidate with a submitted application: the fee obligation payment creates from ApplicationSubmitted. */
  async function candidateWithFee(extra: { category?: string; feeWaiverClaimed?: boolean } = {}) {
    const candidateId = randomUUID();
    const applicationId = randomUUID();
    await run(createObligation({ outbox: out, settings }), {
      payload: { applicationId, candidateId, category: 'GEN', feeWaiverClaimed: false, ...extra },
    });
    const [fee] = await database.db
      .select()
      .from(feeObligation)
      .where(eq(feeObligation.sourceId, applicationId));
    const headers = signIdentity({ userId: randomUUID(), role: 'CANDIDATE', candidateId }, SECRET);
    return { candidateId, applicationId, fee: fee!, headers };
  }

  const startOrder = async (
    headers: Record<string, string>,
    obligationId: string,
    key: string = randomUUID(),
  ) =>
    inject(payment, {
      method: 'POST',
      url: `/me/fees/${obligationId}/orders`,
      headers: { ...headers, 'idempotency-key': key },
    });

  /** What the checkout page's form posts: the amount and its signature, taken from the order's redirect URL. */
  const payAtGateway = (order: { orderId: string; redirectUrl: string }, amountPaise?: number) => {
    const link = new URL(order.redirectUrl);
    return fetch(`${simUrl}/checkout/${order.orderId}/pay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        amountPaise: amountPaise ?? Number(link.searchParams.get('amountPaise')),
        sig: link.searchParams.get('sig'),
      }),
    });
  };
  type OrderBody = { orderId: string; redirectUrl: string };

  const setFaults = (faults: object) =>
    fetch(`${simUrl}/control/faults`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(faults),
    });

  const callback = (body: object, secret = CALLBACK_SECRET) => {
    const raw = JSON.stringify(body);
    // Signatures use wall time.
    return inject(payment, {
      method: 'POST',
      url: '/callbacks/payment',
      rawBody: raw,
      headers: signWebhook(secret, raw, Date.now()),
    });
  };

  const count = async (table: 'ledger' | 'FeePaid', obligationId: string, kind?: string) => {
    if (table === 'FeePaid') {
      return (
        await database.db
          .select()
          .from(outbox)
          .where(and(eq(outbox.eventType, 'FeePaid'), eq(outbox.aggregateId, obligationId)))
      ).length;
    }
    return (
      await database.db
        .select()
        .from(ledgerEntry)
        .where(
          kind
            ? and(eq(ledgerEntry.obligationId, obligationId), sql`${ledgerEntry.kind} = ${kind}`)
            : eq(ledgerEntry.obligationId, obligationId),
        )
    ).length;
  };

  /** Releases due scheduled jobs and runs every QueryOrderStatus / SendRefund among them, like the reconciler. */
  async function runDueJobs() {
    await scheduler.releaseDue();
    const jobs = await database.db.execute<{
      event_id: string;
      event_type: string;
      payload: unknown;
    }>(
      sql`SELECT event_id, event_type, payload FROM outbox WHERE job_queue IS NOT NULL AND published_at IS NULL ORDER BY seq`,
    );
    const gateway = new HttpPaymentGateway(simUrl, 500);
    for (const job of jobs.rows) {
      const handler =
        job.event_type === 'SendRefund' || job.event_type === 'QueryRefundStatus'
          ? reconcileRefund({ db: database.db, clock, ledger, gateway, scheduler, logger })
          : queryOrderStatus({
              db: database.db,
              clock,
              ledger,
              gateway,
              scheduler,
              logger,
              statusCheckAfterMs: settings.statusCheckAfterMs,
            });
      await run(handler, { type: job.event_type, payload: job.payload });
      await database.db.execute(
        sql`UPDATE outbox SET published_at = now() WHERE event_id = ${job.event_id}`,
      );
    }
    return jobs.rows.map((j) => j.event_type);
  }

  beforeAll(async () => {
    testDb = await createTestDatabase();
    database = createDatabase({ url: testDb.url, tables });
    await runPlatformMigrations(database);
    await runMigrations(database, fileURLToPath(new URL('../drizzle', import.meta.url)));
    scheduler = new Scheduler({ database, outbox: out, clock });
    ledger = new Ledger({
      db: database.db,
      clock,
      outbox: out,
      scheduler,
      logger,
      lateCheckAfterMs: 2 * 3_600_000,
    });
    payment = buildPayment({
      db: database.db,
      clock,
      logger,
      identitySecret: SECRET,
      callbackSecret: CALLBACK_SECRET,
      outbox: out,
      scheduler,
      ledger,
      settings,
    });
    paymentServer = await listen(payment, 0, '127.0.0.1');
    const paymentUrl = `http://127.0.0.1:${(paymentServer.address() as AddressInfo).port}`;
    sim = buildSimulator({
      logger,
      callbackUrl: `${paymentUrl}/callbacks/payment`,
      secret: CALLBACK_SECRET,
      timeoutMs: 50,
    });
    simServer = await listen(sim.app, 0, '127.0.0.1');
    simUrl = `http://127.0.0.1:${(simServer.address() as AddressInfo).port}`;
  });

  beforeEach(async () => {
    await fetch(`${simUrl}/control/reset`, { method: 'POST' });
  });

  afterAll(async () => {
    await closeInjected(payment);
    if (paymentServer) await closeServer(paymentServer);
    if (simServer) await closeServer(simServer);
    await database?.close();
    await testDb?.drop();
  });

  it('creates ₹500 due from ApplicationSubmitted, waived for an accepted claim, once per application', async () => {
    const due = await candidateWithFee();
    expect(due.fee).toMatchObject({ kind: 'EXAM_FEE', amountPaise: 50_000, status: 'DUE' });
    const waived = await candidateWithFee({ category: 'SC', feeWaiverClaimed: true });
    expect(waived.fee.status).toBe('WAIVED');
    const general = await candidateWithFee({ category: 'GEN', feeWaiverClaimed: true });
    expect(general.fee.status).toBe('DUE');
    // The same event again (redelivery) creates nothing.
    await run(createObligation({ outbox: out, settings }), {
      payload: {
        applicationId: due.applicationId,
        candidateId: due.candidateId,
        category: 'GEN',
        feeWaiverClaimed: false,
      },
    });
    expect(
      await database.db
        .select()
        .from(feeObligation)
        .where(eq(feeObligation.sourceId, due.applicationId)),
    ).toHaveLength(1);
    const fees = await inject(payment, { url: '/me/fees', headers: due.headers });
    expect(fees.json()).toEqual([
      expect.objectContaining({ obligationId: due.fee.id, status: 'DUE', openOrderId: null }),
    ]);
  });

  it('Scenario 1: gateway timeout, then two success callbacks, one an hour late → one charge, PAID once, one FeePaid', async () => {
    const { fee, headers } = await candidateWithFee();
    const created = await startOrder(headers, fee.id);
    expect(created.statusCode).toBe(201);
    const order = created.json<{ orderId: string; status: string; redirectUrl: string }>();
    expect(order.status).toBe('PENDING');
    expect(order.redirectUrl).toContain(`/checkout/${order.orderId}`);

    // The candidate pays; the gateway times out and its callbacks are delayed. Two distinct success reports exist.
    await setFaults({ timeout: true, duplicateCallbacks: 1 });
    expect((await payAtGateway(order)).status).toBe(504);
    // A timeout is neither success nor failure (FR-PAY-007).
    const afterTimeout = await inject(payment, { url: `/me/orders/${order.orderId}`, headers });
    expect(afterTimeout.json()).toMatchObject({ status: 'PENDING' });
    expect((await startOrder(headers, fee.id)).json()).toMatchObject({
      error: { code: 'ORDER_ALREADY_OPEN' },
    });

    // First success callback arrives.
    expect(await sim.release(1)).toBe(1);
    const paid = await inject(payment, { url: `/me/orders/${order.orderId}`, headers });
    expect(paid.json()).toMatchObject({ status: 'SUCCESS' });

    // An hour later on the platform clock: the second callback, and the scheduled status check, change nothing.
    clock.advance(60 * 60_000);
    expect(await sim.release()).toBe(1);
    await runDueJobs();

    const [after] = await database.db
      .select()
      .from(feeObligation)
      .where(eq(feeObligation.id, fee.id));
    expect(after).toMatchObject({ status: 'PAID', paidOrderId: order.orderId });
    expect(await count('ledger', fee.id, 'CHARGE')).toBe(1);
    expect(await count('ledger', fee.id)).toBe(1);
    expect(await count('FeePaid', fee.id)).toBe(1);
    const events = await database.db
      .select()
      .from(gatewayEvent)
      .where(eq(gatewayEvent.orderId, order.orderId));
    expect(events.map((e) => e.outcome).sort()).toEqual(['CHARGED', 'NO_CHANGE']);
    expect((await startOrder(headers, fee.id)).json()).toMatchObject({
      error: { code: 'NOT_DUE' },
    });
  });

  it('decides 40 concurrent callbacks (repeats, distinct reports, and a late success of a failed order) into one charge and one refund', async () => {
    const { fee, headers } = await candidateWithFee();
    // Order A: never paid; after expiry the status query finds nothing → FAILED, so a new order is allowed.
    const a = (await startOrder(headers, fee.id)).json<{ orderId: string }>().orderId;
    clock.advance(31 * 60_000);
    expect(await runDueJobs()).toContain('QueryOrderStatus');
    const [failed] = await database.db.select().from(paymentOrder).where(eq(paymentOrder.id, a));
    expect(failed?.status).toBe('FAILED');

    const b = (await startOrder(headers, fee.id)).json<{ orderId: string }>().orderId;
    const ok = (orderId: string, gatewayEventId: string) =>
      callback({ gatewayEventId, orderId, status: 'SUCCESS', amountPaise: 50_000 });
    const repeated = `gev_${randomUUID()}`;
    const results = await Promise.all([
      ...Array.from({ length: 15 }, () => ok(b, repeated)),
      ...Array.from({ length: 15 }, () => ok(b, `gev_${randomUUID()}`)),
      ...Array.from({ length: 10 }, () => ok(a, `gev_${randomUUID()}`)),
    ]);
    expect(results.every((r) => r.statusCode === 200)).toBe(true);

    expect(await count('ledger', fee.id, 'CHARGE')).toBe(1);
    expect(await count('ledger', fee.id, 'DUPLICATE_CHARGE')).toBe(1);
    expect(await count('FeePaid', fee.id)).toBe(1);
    const refunds = await database.db
      .select()
      .from(refund)
      .where(eq(refund.sourceType, 'DUPLICATE_ORDER'));
    const mine = refunds.filter((r) => r.orderId === a || r.orderId === b);
    expect(mine).toHaveLength(1);
    const outcomes = (
      await database.db
        .select({ o: gatewayEvent.outcome })
        .from(gatewayEvent)
        .where(sql`${gatewayEvent.orderId} IN (${a}, ${b})`)
    ).map((r) => r.o);
    expect(outcomes.filter((o) => o === 'CHARGED')).toHaveLength(1);
    expect(outcomes.filter((o) => o === 'DUPLICATE_CHARGE')).toHaveLength(1);

    // The refund job runs (twice, as a redelivery would): refunded exactly once, one net charge.
    await runDueJobs();
    await run(
      reconcileRefund({
        db: database.db,
        clock,
        ledger,
        gateway: new HttpPaymentGateway(simUrl),
        scheduler,
        logger,
      }),
      { type: 'SendRefund', payload: { refundId: mine[0]!.id, attempt: 1 } },
    );
    const [r] = await database.db.select().from(refund).where(eq(refund.id, mine[0]!.id));
    expect(r?.status).toBe('CONFIRMED');
    expect(await count('ledger', fee.id, 'REFUND')).toBe(1);
    const net = await database.db.execute<{ net: string }>(
      sql`SELECT sum(amount_paise) AS net FROM ledger_entry WHERE obligation_id = ${fee.id}`,
    );
    expect(Number(net.rows[0]!.net)).toBe(50_000);
    expect(
      (
        await database.db
          .select()
          .from(outbox)
          .where(and(eq(outbox.eventType, 'RefundConfirmed'), eq(outbox.aggregateId, r!.id)))
      ).length,
    ).toBe(1);
  });

  it('turns a status query success into the charge when no callback ever comes, and retries a silent gateway', async () => {
    const { fee, headers } = await candidateWithFee();
    const created = (await startOrder(headers, fee.id)).json<OrderBody>();
    const order = created.orderId;
    await setFaults({ holdCallbacks: true, statusQueryTimeout: true });
    await payAtGateway(created);
    clock.advance(2 * 60_000);
    // The gateway does not answer the query: still PENDING, and another query is scheduled.
    await runDueJobs();
    expect(
      (await database.db.select().from(paymentOrder).where(eq(paymentOrder.id, order)))[0]?.status,
    ).toBe('PENDING');
    const next = await database.db
      .select()
      .from(scheduledJob)
      .where(eq(scheduledJob.dedupKey, `reconcile:order:${order}:2`));
    expect(next).toHaveLength(1);

    await setFaults({ statusQueryTimeout: false });
    clock.advance(5 * 60_000);
    await runDueJobs();
    expect(
      (await database.db.select().from(paymentOrder).where(eq(paymentOrder.id, order)))[0]?.status,
    ).toBe('SUCCESS');
    expect(await count('ledger', fee.id, 'CHARGE')).toBe(1);
    expect(
      (
        await database.db
          .select()
          .from(outbox)
          .where(and(eq(outbox.eventType, 'PaymentReconciled'), eq(outbox.aggregateId, order)))
      ).length,
    ).toBe(1);
    // The held callback arrives afterwards: logged, no change.
    await sim.release();
    expect(await count('ledger', fee.id)).toBe(1);
  });

  it('refuses unsigned or tampered callbacks without storing them, and keeps the ledger append-only', async () => {
    const { fee, headers } = await candidateWithFee();
    const order = (await startOrder(headers, fee.id)).json<{ orderId: string }>().orderId;
    const forged = await callback(
      { gatewayEventId: 'gev_forged', orderId: order, status: 'SUCCESS' },
      'wrong-secret',
    );
    expect(forged.statusCode).toBe(401);
    const unsigned = await inject(payment, {
      method: 'POST',
      url: '/callbacks/payment',
      payload: { gatewayEventId: 'gev_x', orderId: order, status: 'SUCCESS' },
    });
    expect(unsigned.statusCode).toBe(401);
    expect(
      await database.db
        .select()
        .from(gatewayEvent)
        .where(eq(gatewayEvent.gatewayEventId, 'gev_forged')),
    ).toEqual([]);

    await callback({
      gatewayEventId: `gev_${randomUUID()}`,
      orderId: order,
      status: 'SUCCESS',
      amountPaise: 50_000,
    });
    const cause = (query: ReturnType<typeof sql>) =>
      database.db.execute(query).then(
        () => 'allowed',
        (err: Error) => String((err.cause as Error | undefined)?.message ?? err.message),
      );
    expect(await cause(sql`UPDATE ledger_entry SET amount_paise = 0`)).toMatch(/append-only/);
    expect(await cause(sql`DELETE FROM ledger_entry`)).toMatch(/append-only/);
  });

  it('replays an order request with the same Idempotency-Key, and hides other candidates’ orders', async () => {
    const { fee, headers } = await candidateWithFee();
    const key = randomUUID();
    const first = await startOrder(headers, fee.id, key);
    const again = await startOrder(headers, fee.id, key);
    expect(again.statusCode).toBe(201);
    expect(again.json()).toEqual(first.json());
    expect(
      await database.db.select().from(paymentOrder).where(eq(paymentOrder.obligationId, fee.id)),
    ).toHaveLength(1);
    expect((await startOrder(headers, fee.id, '')).statusCode).toBe(400);

    const other = await candidateWithFee();
    const orderId = first.json<{ orderId: string }>().orderId;
    expect(
      (await inject(payment, { url: `/me/orders/${orderId}`, headers: other.headers })).statusCode,
    ).toBe(404);
    expect((await startOrder(other.headers, fee.id)).statusCode).toBe(404);
  });

  const orderRow = async (orderId: string) =>
    (await database.db.select().from(paymentOrder).where(eq(paymentOrder.id, orderId)))[0]!;
  const refundsOf = (orderId: string) =>
    database.db.select().from(refund).where(eq(refund.orderId, orderId));

  it('refuses an edited checkout amount; a wrong amount taken anyway fails the order, is refunded once, and the candidate can pay again', async () => {
    const { fee, headers } = await candidateWithFee();
    const first = (await startOrder(headers, fee.id)).json<OrderBody>();
    // The candidate edits ?amountPaise= to ₹1: the gateway refuses the checkout, nothing is taken.
    const tampered = await payAtGateway(first, 100);
    expect(tampered.status).toBe(400);
    expect(await tampered.json()).toMatchObject({ error: { code: 'AMOUNT_TAMPERED' } });

    // A gateway fault takes ₹1 anyway and reports it.
    await setFaults({ chargeAmountPaise: 100, duplicateCallbacks: 1 });
    expect((await payAtGateway(first)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 200));
    const outcomes = (
      await database.db.select().from(gatewayEvent).where(eq(gatewayEvent.orderId, first.orderId))
    ).map((e) => e.outcome);
    // The second report of the same wrong charge changes nothing.
    expect(outcomes.sort()).toEqual(['AMOUNT_MISMATCH', 'NO_CHANGE']);
    expect(await orderRow(first.orderId)).toMatchObject({
      status: 'FAILED',
      failureReason: 'AMOUNT_MISMATCH',
    });
    const [still] = await database.db
      .select()
      .from(feeObligation)
      .where(eq(feeObligation.id, fee.id));
    expect(still?.status).toBe('DUE');
    expect(await count('ledger', fee.id, 'MISMATCHED_CHARGE')).toBe(1);
    expect(await count('ledger', fee.id, 'CHARGE')).toBe(0);
    expect(await refundsOf(first.orderId)).toEqual([
      expect.objectContaining({
        sourceType: 'AMOUNT_MISMATCH',
        amountPaise: 100,
        status: 'REQUESTED',
      }),
    ]);
    expect(
      await database.db
        .select()
        .from(outbox)
        .where(
          and(eq(outbox.eventType, 'PaymentAmountMismatch'), eq(outbox.aggregateId, first.orderId)),
        ),
    ).toHaveLength(1);
    // No order is left open, so the candidate is not locked out.
    const fees = await inject(payment, { url: '/me/fees', headers });
    expect(fees.json()).toEqual([expect.objectContaining({ status: 'DUE', openOrderId: null })]);

    // The refund runs on the platform clock: ₹1 back, once.
    await runDueJobs();
    expect((await refundsOf(first.orderId))[0]?.status).toBe('CONFIRMED');
    expect(await count('ledger', fee.id, 'REFUND')).toBe(1);

    // Paying again works.
    await setFaults({ chargeAmountPaise: null, duplicateCallbacks: 0 });
    const second = await startOrder(headers, fee.id);
    expect(second.statusCode).toBe(201);
    expect((await payAtGateway(second.json<OrderBody>())).status).toBe(200);
    await new Promise((r) => setTimeout(r, 200));
    const [paid] = await database.db
      .select()
      .from(feeObligation)
      .where(eq(feeObligation.id, fee.id));
    expect(paid?.status).toBe('PAID');
    const net = await database.db.execute<{ net: string }>(
      sql`SELECT sum(amount_paise) AS net FROM ledger_entry WHERE obligation_id = ${fee.id}`,
    );
    expect(Number(net.rows[0]!.net)).toBe(50_000);

    // A callback without the amount taken is refused, not stored.
    const noAmount = await callback({
      gatewayEventId: 'gev_no_amount',
      orderId: second.json<OrderBody>().orderId,
      status: 'SUCCESS',
    });
    expect(noAmount.statusCode).toBe(422);
    expect(
      await database.db
        .select()
        .from(gatewayEvent)
        .where(eq(gatewayEvent.gatewayEventId, 'gev_no_amount')),
    ).toEqual([]);
  });

  it('after expiry, keeps backing off for a silent gateway, then fails the order with an alert instead of polling forever', async () => {
    const { fee, headers } = await candidateWithFee();
    const order = (await startOrder(headers, fee.id)).json<OrderBody>();
    await setFaults({ holdCallbacks: true, statusQueryTimeout: true });
    await payAtGateway(order);
    // Three and a half hours, a minute at a time.
    for (let minute = 0; minute < 210; minute += 1) {
      clock.advance(60_000);
      await runDueJobs();
    }
    const released = await database.db.execute<{ n: string }>(
      sql`SELECT count(*) AS n FROM scheduled_job
          WHERE dedup_key LIKE ${`reconcile:order:${order.orderId}:%`} AND dedup_key NOT LIKE '%:late'
            AND released_at IS NOT NULL`,
    );
    const queries = Number(released.rows[0]!.n);
    // 2, 4, 8 min, at expiry (30), then every 30 min to expiry + 2 h: a handful, never one a second.
    expect(queries).toBeGreaterThanOrEqual(5);
    expect(queries).toBeLessThanOrEqual(MAX_QUERY_ATTEMPTS);
    expect(await orderRow(order.orderId)).toMatchObject({
      status: 'FAILED',
      failureReason: 'NO_ANSWER',
    });
    expect(await count('ledger', fee.id)).toBe(0);
    // A late success still counts: one more query is scheduled for it, and the held callback charges the fee.
    expect(
      await database.db
        .select()
        .from(scheduledJob)
        .where(eq(scheduledJob.dedupKey, `reconcile:order:${order.orderId}:late`)),
    ).toHaveLength(1);
    await sim.release();
    expect(await count('ledger', fee.id, 'CHARGE')).toBe(1);
  });

  it('keeps a pending refund going on the platform clock (no dead-lettering), and stops with an alert after ~72 h', async () => {
    await setFaults({ chargeAmountPaise: 100, refundPending: true });
    const pending: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const { headers, fee } = await candidateWithFee();
      const order = (await startOrder(headers, fee.id)).json<OrderBody>();
      await payAtGateway(order);
      pending.push(order.orderId);
    }
    await new Promise((r) => setTimeout(r, 200));
    const [keep, giveUp] = pending as [string, string];

    // Sent, accepted as PENDING, then asked about along the ladder.
    await runDueJobs();
    for (const delay of REFUND_LADDER_MS.slice(0, 4)) {
      expect((await refundsOf(keep))[0]?.status).toBe('SENT');
      clock.advance(delay);
      expect(await runDueJobs()).toContain('QueryRefundStatus');
    }
    // The first refund settles at the gateway (the other stays pending): confirmed once at its next query.
    const [first] = await refundsOf(keep);
    expect(await count('ledger', (await orderRow(keep)).obligationId, 'REFUND')).toBe(0);
    await setFaults({ refundPending: false });
    await fetch(`${simUrl}/refunds/${first!.id}`);
    await setFaults({ refundPending: true });
    clock.advance(REFUND_LADDER_MS[4]);
    await runDueJobs();
    expect((await refundsOf(keep))[0]?.status).toBe('CONFIRMED');
    expect(await count('ledger', (await orderRow(keep)).obligationId, 'REFUND')).toBe(1);

    // The other never settles: it keeps going for ~72 h, then stops (no job left), still SENT.
    for (const delay of REFUND_LADDER_MS.slice(5)) {
      clock.advance(delay);
      await runDueJobs();
    }
    clock.advance(24 * 60 * 60_000);
    expect(await runDueJobs()).toEqual([]);
    const [stuck] = await refundsOf(giveUp);
    expect(stuck).toMatchObject({ status: 'SENT', attempts: REFUND_LADDER_MS.length + 1 });
    expect(await count('ledger', (await orderRow(giveUp)).obligationId, 'REFUND')).toBe(0);
  });
});
