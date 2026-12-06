import { useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router';
import { api, ApiError } from '../api';
import { when, words } from '../format';
import type { NotificationItem } from '../types';
import { ErrorText, Loading, useToken } from '../ui';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A candidate's notifications (FR-NOTIF), for support: what was sent, when and why, one per event version. Open from a
 * run's changes or exceptions, or paste a candidate id.
 */
export function Notifications() {
  const token = useToken();
  const [params, setParams] = useSearchParams();
  const candidateId = params.get('candidateId') ?? '';
  const [typed, setTyped] = useState(candidateId);
  const [error, setError] = useState<unknown>(null);
  const valid = UUID.test(candidateId);
  const list = useQuery({
    queryKey: ['notifications', token, candidateId],
    queryFn: () =>
      api<{ items: NotificationItem[] }>(
        `/admin/notifications?candidateId=${encodeURIComponent(candidateId)}`,
        { token },
      ),
    enabled: valid,
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const id = typed.trim();
    if (!UUID.test(id)) {
      setError(new ApiError(422, 'FORM', 'A candidate id looks like 3f2b…-…: 36 characters.'));
      return;
    }
    setError(null);
    setParams({ candidateId: id });
  };

  return (
    <section>
      <h1>Notifications</h1>
      <form className="form card" onSubmit={submit}>
        <label>
          Candidate id
          <input
            name="candidateId"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            required
          />
        </label>
        <ErrorText error={error} />
        <div>
          <button type="submit">Look up</button>
        </div>
      </form>
      {valid &&
        (list.isPending ? (
          <Loading what="notifications" />
        ) : list.error ? (
          <ErrorText error={list.error} />
        ) : list.data.items.length === 0 ? (
          <p className="card">No notifications for this candidate.</p>
        ) : (
          <table className="table" data-testid="notifications">
            <thead>
              <tr>
                <th>When</th>
                <th>What</th>
                <th>Channel</th>
                <th>Details</th>
              </tr>
            </thead>
            <tbody>
              {list.data.items.map((n) => (
                <tr key={n.id}>
                  <td>{when(n.createdAt)}</td>
                  <td>
                    {words(n.type)} <small className="muted">v{n.sourceVersion}</small>
                  </td>
                  <td>{words(n.channel)}</td>
                  <td>
                    {Object.entries(n.data)
                      .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
                      .join(' · ')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ))}
    </section>
  );
}
