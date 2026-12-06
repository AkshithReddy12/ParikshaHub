import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import { when, words } from '../format';
import type { Marks as MarksView } from '../types';
import { ErrorText, Loading, useToken } from '../ui';

/** The candidate's marks per answer key version, what each key revision changed, and normalised marks. */
export function Marks() {
  const token = useToken();
  const marks = useQuery({
    queryKey: ['marks', token],
    queryFn: () => api<MarksView>('/me/marks', { token }),
  });
  if (marks.isPending) return <Loading what="your marks" />;
  if (marks.error) return <ErrorText error={marks.error} />;
  const exams = marks.data.exams.filter((e) => e.marks.length > 0);
  return (
    <section>
      <h1>Marks</h1>
      {exams.length === 0 && (
        <p className="card">
          No marks yet. They appear here once your answer sheet is scored against a published key.
        </p>
      )}
      {exams.map((e) => (
        <div key={`${e.examId}:${e.rollNo}`} className="card">
          <h2>
            {e.examId} · roll {e.rollNo}
            {e.shiftId && <> · shift {e.shiftId}</>}
          </h2>
          <table className="table">
            <thead>
              <tr>
                <th>Key version</th>
                <th>Marks</th>
                <th>Correct</th>
                <th>Wrong</th>
                <th>Blank</th>
                <th>Scored</th>
              </tr>
            </thead>
            <tbody>
              {e.marks.map((m) => (
                <tr key={m.keyVersion}>
                  <td>
                    {m.keyVersion} ({words(m.keyStatus)})
                  </td>
                  <td>
                    <strong>{m.raw}</strong>
                  </td>
                  <td>{m.correct}</td>
                  <td>{m.wrong}</td>
                  <td>{m.blank}</td>
                  <td>{when(m.scoredAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {e.revisions?.map((r) => (
            <div key={`${r.fromKey}-${r.toKey}`} className="revision">
              <h3>
                Key {r.fromKey} → {r.toKey}: {r.raw.from} → {r.raw.to} ({r.raw.change})
              </h3>
              {r.reason && <p className="muted">{r.reason}</p>}
              <table className="table">
                <thead>
                  <tr>
                    <th>Question</th>
                    <th>You marked</th>
                    <th>Key</th>
                    <th>Result</th>
                    <th>Change</th>
                  </tr>
                </thead>
                <tbody>
                  {r.questions.map((q) => (
                    <tr key={q.q}>
                      <td>{q.q}</td>
                      <td>{q.marked || '—'}</td>
                      <td>
                        {q.key.from} → {q.key.to}
                      </td>
                      <td>
                        {q.outcome.from} → {q.outcome.to}
                      </td>
                      <td>{q.change}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
          {e.normalised && e.normalised.length > 0 && (
            <p>
              Normalised marks:{' '}
              {e.normalised.map((n, i) => (
                <span key={n.normalisationVersion}>
                  {i > 0 && ' → '}
                  <strong>{n.normalised}</strong> (v{n.normalisationVersion}
                  {n.change ? `, ${n.change}` : ''})
                </span>
              ))}
            </p>
          )}
        </div>
      ))}
    </section>
  );
}
