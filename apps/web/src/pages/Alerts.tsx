import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../api';
import { when, words } from '../format';
import type { OpsAlert } from '../types';
import { Badge, ErrorText, Loading, useAction, useToken } from '../ui';

type Filter = 'OPEN' | 'RESOLVED' | 'ALL';

/**
 * Operator alerts (Scenario 16): a hub batch with sheets that could not be read, naming the hub, the batch and each
 * sheet. Someone acknowledges an alert to say they are on it; it resolves on its own when every sheet in it has been
 * rescanned and accepted. Asked for again every 10 seconds.
 */
export function Alerts() {
  const token = useToken();
  const [filter, setFilter] = useState<Filter>('OPEN');
  const alerts = useQuery({
    queryKey: ['alerts', token, filter],
    queryFn: () =>
      api<{ items: OpsAlert[] }>(`/admin/alerts${filter === 'ALL' ? '' : `?status=${filter}`}`, {
        token,
      }),
    refetchInterval: 10_000,
  });
  return (
    <section>
      <h1>Alerts</h1>
      <div className="row" role="group" aria-label="Show">
        {(['OPEN', 'RESOLVED', 'ALL'] as const).map((f) => (
          <button
            key={f}
            type="button"
            className={f === filter ? undefined : 'link'}
            aria-pressed={f === filter}
            onClick={() => setFilter(f)}
          >
            {f === 'ALL' ? 'All' : words(f)}
          </button>
        ))}
      </div>
      {alerts.isPending && <Loading what="alerts" />}
      <ErrorText error={alerts.error} />
      {alerts.data?.items.length === 0 && (
        <p className="card">
          {filter === 'OPEN' ? 'No open alerts.' : 'No alerts.'} An alert opens when a hub sends a
          sheet that cannot be read.
        </p>
      )}
      {alerts.data?.items.map((a) => (
        <AlertCard key={a.id} alert={a} />
      ))}
    </section>
  );
}

function AlertCard({ alert: a }: { alert: OpsAlert }) {
  const token = useToken();
  const queries = useQueryClient();
  const action = useAction();
  const ack = () =>
    void action
      .run((key) =>
        api(`/admin/alerts/${a.id}/ack`, {
          token,
          method: 'POST',
          headers: { 'idempotency-key': key },
        }).then(() => undefined),
      )
      .then(() => queries.invalidateQueries({ queryKey: ['alerts', token] }));
  return (
    <div className="card" data-testid={`alert-${a.batchId}`}>
      <h2>
        {a.kind === 'SHEET_QUARANTINED' ? 'Sheets set aside' : words(a.kind)} · hub {a.hubId} ·
        batch {a.batchId} <Badge tone={a.status === 'OPEN' ? 'bad' : 'ok'}>{words(a.status)}</Badge>
      </h2>
      <p className="muted">
        Opened {when(a.openedAt)}.{' '}
        {a.status === 'OPEN'
          ? `${a.openSheets} sheets still to rescan.`
          : `Resolved ${when(a.resolvedAt)}: every sheet was rescanned.`}{' '}
        {a.acknowledgedAt && `Acknowledged ${when(a.acknowledgedAt)}.`}
      </p>
      <table className="table">
        <thead>
          <tr>
            <th>Sheet</th>
            <th>Reason</th>
            <th>Set aside</th>
            <th>Rescanned</th>
          </tr>
        </thead>
        <tbody>
          {a.sheets.map((s) => (
            <tr key={`${s.sheetId}:${s.scanNo}`}>
              <td>{s.sheetKey}</td>
              <td>{s.reason}</td>
              <td>{when(s.quarantinedAt)}</td>
              <td>{s.resolvedAt ? when(s.resolvedAt) : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {a.status === 'OPEN' && !a.acknowledgedAt && (
        <button type="button" disabled={action.busy} onClick={ack}>
          Acknowledge
        </button>
      )}
      <ErrorText error={action.error} />
    </div>
  );
}
