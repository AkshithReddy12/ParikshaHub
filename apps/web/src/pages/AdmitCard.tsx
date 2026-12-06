import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { api } from '../api';
import { when, words } from '../format';
import type { CardStatus, MyCard } from '../types';
import { Badge, ErrorText, Loading, useToken } from '../ui';

const EXPLAIN: Record<CardStatus, string> = {
  NOT_ALLOCATED:
    'You do not have an exam seat yet. Your admit card is made once seats are allocated.',
  PENDING: 'You have a seat. Your admit card is waiting to be drawn.',
  QUEUED: 'Your admit card is in the queue to be drawn.',
  GENERATING: 'Your admit card is being drawn now.',
  READY: 'Your admit card is ready.',
  FAILED:
    'Your admit card could not be drawn from your photo. Upload a new photo on the application page.',
  SUPERSEDED:
    'Your details or seat changed: a new admit card is being drawn. Do not use the old one.',
  WITHDRAWN:
    'Your seat was withdrawn, so you have no admit card. You will be told when a seat is found.',
};
const WAITING: CardStatus[] = ['PENDING', 'QUEUED', 'GENERATING', 'SUPERSEDED'];

/** The candidate's admit card: status, centre and shift, a short-lived download link and the QR check. */
export function AdmitCard() {
  const token = useToken();
  const card = useQuery({
    queryKey: ['card', token],
    queryFn: () => api<MyCard>('/me/admit-card', { token }),
    refetchInterval: (q) => (q.state.data && WAITING.includes(q.state.data.status) ? 3_000 : false),
  });
  const [downloadError, setDownloadError] = useState<unknown>(null);
  const [opening, setOpening] = useState(false);

  if (card.isPending) return <Loading what="your admit card" />;
  if (card.error) return <ErrorText error={card.error} />;
  const c = card.data;

  const download = async () => {
    setOpening(true);
    setDownloadError(null);
    try {
      const link = await api<{ url: string }>('/me/admit-card/download', { token, method: 'POST' });
      window.location.assign(link.url);
    } catch (err) {
      setDownloadError(err);
    } finally {
      setOpening(false);
    }
  };

  return (
    <section>
      <h1>Admit card</h1>
      <div className="card">
        <p>
          <Badge tone={c.status === 'READY' ? 'ok' : c.status === 'FAILED' ? 'bad' : 'warn'}>
            {words(c.status)}
          </Badge>{' '}
          {EXPLAIN[c.status]}
        </p>
        {(c.centre || c.version !== undefined) && (
          <dl>
            {c.centre && (
              <>
                <dt>Centre</dt>
                <dd data-testid="card-centre">{c.centre}</dd>
              </>
            )}
            {c.shift && (
              <>
                <dt>Shift</dt>
                <dd>{c.shift}</dd>
              </>
            )}
            {c.version !== undefined && (
              <>
                <dt>Card version</dt>
                <dd>{c.version}</dd>
              </>
            )}
            {c.priority === 'PRIORITY' && (
              <>
                <dt>Queue</dt>
                <dd>Priority (a reissue)</dd>
              </>
            )}
            {c.updatedAt && (
              <>
                <dt>Updated</dt>
                <dd>{when(c.updatedAt)}</dd>
              </>
            )}
          </dl>
        )}
        {c.status === 'READY' && (
          <div className="row">
            <button type="button" onClick={() => void download()} disabled={opening}>
              {opening ? 'Opening…' : 'Download admit card (PDF)'}
            </button>
            {c.qrToken && (
              <Link to={`/check/${c.qrToken}`}>Check this card as an invigilator would</Link>
            )}
          </div>
        )}
        <ErrorText error={downloadError} />
        {c.status === 'FAILED' && <Link to="/me/application">Change your photo</Link>}
      </div>
      <p className="muted small">
        The download link works for a few minutes; ask for a new one any time.
      </p>
    </section>
  );
}
