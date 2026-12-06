import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { api } from '../api';
import { rupees, when, words } from '../format';
import type { Fee, Order } from '../types';
import { Badge, ErrorText, Loading, useToken } from '../ui';

const KIND: Record<Fee['kind'], string> = {
  EXAM_FEE: 'Exam fee',
  OBJECTION_FEE: 'Answer key objection fee',
};
const FEE_TONE = { DUE: 'warn', PAID: 'ok', WAIVED: 'ok', CANCELLED: 'info' } as const;

/**
 * Fees (FR-PAY): pay a due fee at the payment gateway (the simulator), which sends the browser back here with the
 * order id. The order stays PENDING until the gateway confirms it, so this page asks again until it does.
 */
export function Fees() {
  const token = useToken();
  const [params, setParams] = useSearchParams();
  const returned = params.get('orderId');
  const fees = useQuery({
    queryKey: ['fees', token],
    queryFn: () => api<Fee[]>('/me/fees', { token }),
    // Fees appear a moment after submission (payment learns of it from an event).
    refetchInterval: (q) => (q.state.data?.length === 0 ? 2_000 : false),
  });

  return (
    <section>
      <h1>Fees</h1>
      {returned && (
        <ReturnedOrder orderId={returned} onDone={() => setParams({}, { replace: true })} />
      )}
      {fees.isPending ? (
        <Loading what="your fees" />
      ) : fees.error ? (
        <ErrorText error={fees.error} />
      ) : fees.data.length === 0 ? (
        <p className="card">
          No fees yet. Your exam fee appears here once your{' '}
          <Link to="/me/application">application</Link> is submitted.
        </p>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Fee</th>
              <th>Amount</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {fees.data.map((f) => (
              <FeeRow key={f.obligationId} fee={f} />
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function FeeRow({ fee }: { fee: Fee }) {
  const token = useToken();
  const queries = useQueryClient();
  const [key] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const pay = async () => {
    setBusy(true);
    setError(null);
    try {
      const order = fee.openOrderId
        ? await api<Order>(`/me/orders/${fee.openOrderId}`, { token })
        : await api<Order>(`/me/fees/${fee.obligationId}/orders`, {
            token,
            method: 'POST',
            headers: { 'idempotency-key': key },
          });
      // To the gateway's checkout page; it links back to /me/fees?orderId=….
      window.location.assign(order.redirectUrl);
    } catch (err) {
      setError(err);
      setBusy(false);
      await queries.invalidateQueries({ queryKey: ['fees', token] });
    }
  };

  return (
    <tr>
      <td>{KIND[fee.kind]}</td>
      <td>{rupees(fee.amountPaise)}</td>
      <td>
        <Badge tone={FEE_TONE[fee.status]}>{words(fee.status)}</Badge>
        {fee.status === 'DUE' && fee.openOrderId && (
          <small className="muted"> · a payment is in progress</small>
        )}
      </td>
      <td>
        {fee.status === 'DUE' && (
          <button type="button" onClick={() => void pay()} disabled={busy}>
            {busy
              ? 'Opening the gateway…'
              : fee.openOrderId
                ? 'Continue payment'
                : `Pay ${rupees(fee.amountPaise)}`}
          </button>
        )}
        <ErrorText error={error} />
      </td>
    </tr>
  );
}

/** Back from the gateway: the order's status, asked again every two seconds until the gateway has confirmed it. */
function ReturnedOrder({ orderId, onDone }: { orderId: string; onDone: () => void }) {
  const token = useToken();
  const queries = useQueryClient();
  const order = useQuery({
    queryKey: ['order', orderId, token],
    queryFn: async () => {
      const o = await api<Order>(`/me/orders/${encodeURIComponent(orderId)}`, { token });
      if (o.status === 'SUCCESS' || o.status === 'FAILED') {
        await queries.invalidateQueries({ queryKey: ['fees', token] });
        await queries.invalidateQueries({ queryKey: ['application', token] });
      }
      return o;
    },
    refetchInterval: (q) =>
      q.state.data && ['SUCCESS', 'FAILED'].includes(q.state.data.status) ? false : 2_000,
  });
  if (order.error) return <ErrorText error={order.error} />;
  const o = order.data;
  if (!o) return <p className="notice">Checking your payment…</p>;
  return (
    <div
      className={`card result ${o.status === 'SUCCESS' ? 'ok' : o.status === 'FAILED' ? 'bad' : ''}`}
      role="status"
    >
      {o.status === 'SUCCESS' && (
        <p className="verdict">Payment received: {rupees(o.amountPaise)}. Thank you.</p>
      )}
      {o.status === 'FAILED' && <p className="verdict">The payment failed. You can try again.</p>}
      {(o.status === 'PENDING' || o.status === 'CREATED') && (
        <p className="verdict">
          Waiting for the gateway to confirm your payment… We never treat a payment as failed until
          the gateway says so. If you were charged, it will show here; the order expires at{' '}
          {when(o.expiresAt)}.
        </p>
      )}
      <button type="button" className="link" onClick={onDone}>
        Dismiss
      </button>
    </div>
  );
}
