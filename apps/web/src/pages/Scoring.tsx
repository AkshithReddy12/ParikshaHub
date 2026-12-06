import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api, ApiError } from '../api';
import { useAuth } from '../auth';
import { EXAM_ID } from '../demo';
import { when, words } from '../format';
import { changedQuestions, keyText, nextKeyStatuses, parseKey, type KeyStatus } from '../hub';
import type { AnswerKeys, PublishedKeys, ScoringProgress } from '../types';
import { Badge, ErrorText, Loading, useAction, useToken } from '../ui';

const SHIFTS = ['S1', 'S2', 'S3'];

/**
 * Answer keys and scoring (FR-KEY, FR-EVAL): each shift's key versions, the sheets evaluation holds, the scoring runs a
 * key starts and the normalisation that follows. The controller publishes a shift's key (a revision re-scores that
 * shift once) and may ask for a new normalisation; the board administrator reads.
 */
export function Scoring() {
  const token = useToken();
  const canWrite = useAuth().session?.role === 'CONTROLLER';
  const progress = useQuery({
    queryKey: ['scoring', token],
    queryFn: () =>
      api<ScoringProgress>(`/admin/scoring?examId=${encodeURIComponent(EXAM_ID)}`, { token }),
    refetchInterval: (q) =>
      q.state.data?.sagas.some((s) => s.state !== 'DONE') ||
      q.state.data?.runs.some((r) => r.status === 'RUNNING')
        ? 2_000
        : 10_000,
  });
  const keys = useQuery({
    queryKey: ['answer-keys', token],
    queryFn: () =>
      api<AnswerKeys>(`/admin/answer-keys?examId=${encodeURIComponent(EXAM_ID)}`, { token }),
  });

  if (progress.isPending || keys.isPending) return <Loading what="answer keys and scoring" />;
  if (progress.error) return <ErrorText error={progress.error} />;
  if (keys.error) return <ErrorText error={keys.error} />;
  const p = progress.data;
  const sheetCount = (shiftId: string, state: string) =>
    p.sheets.find((s) => s.shiftId === shiftId && s.state === state)?.n ?? 0;
  const shifts = [...new Set([...SHIFTS, ...p.sheets.map((s) => s.shiftId)])].sort();

  return (
    <section>
      <h1>Answer keys and scoring</h1>
      <div className="card">
        <h2>Sheets and keys by shift</h2>
        <table className="table" data-testid="shifts">
          <thead>
            <tr>
              <th>Shift</th>
              <th>Sheets to score</th>
              <th>Needing review</th>
              <th>Current key</th>
            </tr>
          </thead>
          <tbody>
            {shifts.map((id) => {
              const k = keys.data.shifts.find((s) => s.shiftId === id)?.current;
              return (
                <tr key={id}>
                  <td>{id}</td>
                  <td>{sheetCount(id, 'SCORABLE').toLocaleString('en-IN')}</td>
                  <td>{sheetCount(id, 'NEEDS_REVIEW').toLocaleString('en-IN')}</td>
                  <td>{k ? `Version ${k.number} (${words(k.status)})` : 'None yet'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <p className="muted" data-testid="normalisation">
          {p.normalisation
            ? `Normalised marks: version ${p.normalisation.number}, ${when(p.normalisation.createdAt)}.`
            : 'No normalisation yet: it follows the first key’s scoring.'}
        </p>
      </div>

      {canWrite && <PublishKey keys={keys.data} />}

      <div className="card">
        <h2>Scoring runs</h2>
        {p.runs.length === 0 ? (
          <p className="muted">None yet. Publishing a key scores its shift.</p>
        ) : (
          <table className="table" data-testid="runs">
            <thead>
              <tr>
                <th>Shift</th>
                <th>Key</th>
                <th>Sheets</th>
                <th>Chunks</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {p.runs.map((r) => (
                <tr key={r.runId}>
                  <td>{r.shiftId}</td>
                  <td>Version {r.keyVersion}</td>
                  <td>{r.sheetCount ?? '—'}</td>
                  <td>
                    {r.chunks.done} of {r.chunks.total}
                  </td>
                  <td>
                    <Badge tone={r.status === 'COMPLETED' ? 'ok' : 'info'}>{words(r.status)}</Badge>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {p.sagas.length > 0 && (
          <>
            <h3>Latest changes</h3>
            <table className="table" data-testid="sagas">
              <tbody>
                {p.sagas.slice(0, 5).map((s) => (
                  <tr key={s.sagaId}>
                    <td>{s.type === 'KEY_PUBLISHED' ? 'Key published' : words(s.type)}</td>
                    <td>{s.reason ?? '—'}</td>
                    <td>
                      <Badge tone={s.state === 'DONE' ? 'ok' : 'info'}>{words(s.state)}</Badge>
                    </td>
                    <td>{when(s.updatedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </div>

      {canWrite && <Normalise />}
    </section>
  );
}

/** Publish one shift's key: the next version, re-scoring that shift once. */
function PublishKey({ keys }: { keys: AnswerKeys }) {
  const token = useToken();
  const queries = useQueryClient();
  const action = useAction();
  const [shiftId, setShiftId] = useState('S1');
  const current = keys.shifts.find((s) => s.shiftId === shiftId)?.current;
  const statuses = nextKeyStatuses(current?.status);
  const [status, setStatus] = useState<KeyStatus | ''>('');
  const [reason, setReason] = useState('');
  const [text, setText] = useState('');
  const [asked, setAsked] = useState(false);
  const [published, setPublished] = useState<PublishedKeys | null>(null);
  const chosen = status && statuses.includes(status) ? status : (statuses[0] ?? '');
  const parsed = parseKey(text);
  const changed =
    current && parsed.questions ? changedQuestions(current.questions, parsed.questions) : null;

  const pickShift = (id: string) => {
    setShiftId(id);
    setStatus('');
    setAsked(false);
    setPublished(null);
    action.reset();
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!parsed.questions) {
      action.setError(new ApiError(422, 'BAD_KEY', parsed.problem));
      return;
    }
    if (reason.trim().length < 3) {
      action.setError(new ApiError(422, 'BAD_REASON', 'Give a reason of at least 3 characters'));
      return;
    }
    if (changed?.length === 0) {
      action.setError(new ApiError(422, 'NO_CHANGE', 'This key is the same as the current one'));
      return;
    }
    if (!asked) {
      setAsked(true);
      return;
    }
    const questions = parsed.questions;
    void action
      .run(async (key) => {
        const result = await api<PublishedKeys>('/admin/answer-keys', {
          token,
          body: {
            examId: EXAM_ID,
            status: chosen,
            reason: reason.trim(),
            shifts: [{ shiftId, questions }],
          },
          headers: { 'idempotency-key': key },
        });
        setPublished(result);
      })
      .then(async (ok) => {
        setAsked(false);
        if (!ok) return;
        setText('');
        setReason('');
        await Promise.all([
          queries.invalidateQueries({ queryKey: ['answer-keys', token] }),
          queries.invalidateQueries({ queryKey: ['scoring', token] }),
        ]);
      });
  };

  const v = published?.versions[0];
  return (
    <form className="card" onSubmit={onSubmit}>
      <h2>Publish a key</h2>
      <p className="muted">
        150 answers in question order, separated by spaces or new lines: A to D, two letters (AC)
        when both are right, X to drop a question. <code>pnpm sample-sheets</code> writes a sample
        key next to the sheets.
      </p>
      <label>
        Shift
        <select value={shiftId} onChange={(e) => pickShift(e.target.value)}>
          {SHIFTS.map((id) => (
            <option key={id}>{id}</option>
          ))}
        </select>
      </label>
      {statuses.length === 0 ? (
        <p>Shift {shiftId} has its final key; nothing can follow it.</p>
      ) : (
        <>
          <label>
            Status
            <select value={chosen} onChange={(e) => setStatus(e.target.value as KeyStatus)}>
              {statuses.map((s) => (
                <option key={s} value={s}>
                  {words(s)}
                </option>
              ))}
            </select>
          </label>
          <label>
            Reason
            <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
          </label>
          <label>
            Answers
            <textarea
              name="key"
              rows={8}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                setAsked(false);
              }}
            />
          </label>
          <div className="row">
            <label>
              Load from a file
              <input
                type="file"
                name="keyFile"
                accept=".txt,text/plain"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void f.text().then((t) => setText(t.trim()));
                  setAsked(false);
                }}
              />
            </label>
            {current && (
              <button
                type="button"
                className="link"
                onClick={() => setText(keyText(current.questions))}
              >
                Start from version {current.number}
              </button>
            )}
          </div>
          {text.trim() && (
            <p className={parsed.problem ? 'error' : 'muted'} data-testid="key-check">
              {parsed.problem ??
                (changed
                  ? `${changed.length} questions differ from version ${current!.number}${
                      changed.length > 0 && changed.length <= 10 ? `: ${changed.join(', ')}` : ''
                    }.`
                  : `150 answers, ${parsed.questions.filter((q) => q.dropped).length} dropped.`)}
            </p>
          )}
          {asked ? (
            <div className="row">
              <p>
                Publishing makes version {(current?.number ?? 0) + 1} ({words(chosen)}) of shift{' '}
                {shiftId}’s key and re-scores its sheets.
                {chosen === 'FINAL' && ' A final key cannot be changed again.'}
              </p>
              <button type="submit" disabled={action.busy}>
                Yes, publish
              </button>
              <button type="button" className="link" onClick={() => setAsked(false)}>
                Back
              </button>
            </div>
          ) : (
            <button type="submit">Publish the key for {shiftId}</button>
          )}
        </>
      )}
      {v && (
        <p data-testid="published">
          Published version {v.number} for shift {v.shiftId}
          {v.changedQuestions
            ? `: ${v.changedQuestions.length} questions changed, the shift is being re-scored.`
            : ': the shift is being scored.'}
        </p>
      )}
      <ErrorText error={action.error} />
    </form>
  );
}

/** A new normalisation on request (for example after late sheets); keys normalise on their own. */
function Normalise() {
  const token = useToken();
  const queries = useQueryClient();
  const action = useAction();
  const [reason, setReason] = useState('');
  const [done, setDone] = useState(false);
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (reason.trim().length < 3) {
      action.setError(new ApiError(422, 'BAD_REASON', 'Give a reason of at least 3 characters'));
      return;
    }
    void action
      .run((key) =>
        api('/admin/normalisation', {
          token,
          body: { examId: EXAM_ID, reason: reason.trim() },
          headers: { 'idempotency-key': key },
        }).then(() => undefined),
      )
      .then(async (ok) => {
        setDone(ok);
        if (ok) setReason('');
        await queries.invalidateQueries({ queryKey: ['scoring', token] });
      });
  };
  return (
    <form className="card" onSubmit={onSubmit}>
      <h2>Normalise again</h2>
      <p className="muted">
        Publishing a key normalises on its own. Ask for a new normalisation when sheets were scored
        after it, for example sheets that arrived late.
      </p>
      <label>
        Reason
        <input
          value={reason}
          onChange={(e) => {
            setReason(e.target.value);
            setDone(false);
          }}
          maxLength={500}
        />
      </label>
      <button type="submit" disabled={action.busy}>
        Normalise again
      </button>
      {done && <p className="muted">Asked for. The new version appears above when it is ready.</p>}
      <ErrorText error={action.error} />
    </form>
  );
}
