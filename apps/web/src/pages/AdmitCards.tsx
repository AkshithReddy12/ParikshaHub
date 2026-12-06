import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../api';
import { useAuth } from '../auth';
import { cardsDone } from '../controller';
import { EXAM_ID } from '../demo';
import { when, words } from '../format';
import type { CardProgress, CardStatus } from '../types';
import { Badge, ErrorText, Loading, useAction, useToken } from '../ui';

const ORDER: CardStatus[] = [
  'PENDING',
  'QUEUED',
  'GENERATING',
  'READY',
  'FAILED',
  'SUPERSEDED',
  'WITHDRAWN',
];

/**
 * Admit-card release (FR-CARD): once seats are published the controller releases the cards; every seated candidate
 * gets one, drawn in the background. Progress by status, asked for again while cards are being drawn. Releasing again
 * only fills gaps.
 */
export function AdmitCards() {
  const token = useToken();
  const queries = useQueryClient();
  const canWrite = useAuth().session?.role === 'CONTROLLER';
  const action = useAction();
  const [asked, setAsked] = useState(false);
  const progress = useQuery({
    queryKey: ['cards', token],
    queryFn: () =>
      api<CardProgress>(`/admin/admit-cards?examId=${encodeURIComponent(EXAM_ID)}`, { token }),
    refetchInterval: (q) => (q.state.data && cardsDone(q.state.data).working ? 3_000 : false),
  });

  const release = () =>
    void action
      .run((key) =>
        api('/admin/admit-cards/release', {
          token,
          body: { examId: EXAM_ID },
          headers: { 'idempotency-key': key },
        }).then(() => undefined),
      )
      .then(async () => {
        setAsked(false);
        await queries.invalidateQueries({ queryKey: ['cards', token] });
      });

  if (progress.isPending) return <Loading what="admit-card progress" />;
  if (progress.error) return <ErrorText error={progress.error} />;
  const p = progress.data;
  const { ready, working, missing } = cardsDone(p);

  return (
    <section>
      <h1>Admit cards</h1>
      <div className="card">
        <p data-testid="cards-progress">
          {p.releasedAt
            ? `Released ${when(p.releasedAt)}. ${ready.toLocaleString('en-IN')} of ${p.seated.toLocaleString('en-IN')} seated candidates have a card.`
            : `Not released. ${p.seated.toLocaleString('en-IN')} candidates are seated.`}{' '}
          {working && <Badge tone="info">Drawing cards</Badge>}
        </p>
        {p.releasedAt && !working && missing > 0 && (
          <p className="muted">
            {missing} seated candidates have no card and none on the way (for example a seat just
            withdrawn or a centre not yet published to admit cards). Releasing again draws the
            missing ones.
          </p>
        )}
        {p.failed > 0 && (
          <p className="error">
            {p.failed} cards could not be drawn (usually an unreadable photo). They are drawn again
            when the candidate uploads a new photo.
          </p>
        )}
        <table className="table">
          <tbody>
            {ORDER.filter((s) => p.cards[s]).map((s) => (
              <tr key={s}>
                <th>{words(s)}</th>
                <td>{p.cards[s]!.toLocaleString('en-IN')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {canWrite && (
        <div className="card">
          <h2>{p.releasedAt ? 'Release again' : 'Release the cards'}</h2>
          <p className="muted">
            {p.releasedAt
              ? 'Releasing again draws cards only for seated candidates who have none.'
              : 'Every seated candidate gets a card with their centre, shift and QR code. Candidates can download it once it is ready.'}
          </p>
          {asked ? (
            <div className="row">
              <button type="button" disabled={action.busy} onClick={release}>
                Yes, release for {p.seated.toLocaleString('en-IN')} candidates
              </button>
              <button type="button" className="link" onClick={() => setAsked(false)}>
                Back
              </button>
            </div>
          ) : (
            <button type="button" onClick={() => setAsked(true)} disabled={p.seated === 0}>
              {p.releasedAt ? 'Release again' : 'Release admit cards'}
            </button>
          )}
          <ErrorText error={action.error} />
        </div>
      )}
    </section>
  );
}
