import { useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api, ApiError } from '../api';
import { EXAM_ID } from '../demo';
import { isPart, pickSheets, type PickedSheet } from '../hub';
import { words } from '../format';
import type { UploadSession } from '../types';
import { sha256Hex } from '../upload';
import { Badge, ErrorText, useToken } from '../ui';

const SHIFTS = ['S1', 'S2', 'S3'];

/** Today's date as a batch id, e.g. B-20261206-1, so a hub's first batch of the day needs no typing. */
const defaultBatch = () => `B-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}-1`;

/**
 * A scanning hub sends a batch of answer sheets (FR-SCAN): the manifest (every sheet's key and SHA-256) opens the
 * batch's session, then only the sheets the session still misses are sent, then the batch is committed. Sending again
 * after a dropped connection resumes: the same batch id reopens the same session and sends what is missing.
 * Sample sheets: `pnpm sample-sheets` (at most 30).
 */
export function HubUpload() {
  const token = useToken();
  const [batchId, setBatchId] = useState(defaultBatch);
  const [shiftId, setShiftId] = useState('S1');
  const [files, setFiles] = useState<File[]>([]);
  const [sent, setSent] = useState<{ done: number; of: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);

  const picked = pickSheets(files, EXAM_ID, shiftId);
  const session = useQuery({
    queryKey: ['hub-session', token, sessionId],
    enabled: sessionId !== null,
    queryFn: () => api<UploadSession>(`/hub/sessions/${sessionId}`, { token }),
    // Until every sent sheet is read by the ingest worker (accepted or set aside).
    refetchInterval: (q) => (q.state.data && q.state.data.pendingCount > 0 ? 2_000 : false),
  });

  const send = async (sheets: PickedSheet[]) => {
    const hashed = await Promise.all(
      sheets.map(async (s) => {
        const data = await s.file.arrayBuffer();
        return { ...s, data, sha256: await sha256Hex(data) };
      }),
    );
    const opened = await api<UploadSession>('/hub/sessions', {
      token,
      body: {
        batchId,
        examId: EXAM_ID,
        shiftId,
        sheets: hashed.map((s) => ({ sheetKey: s.sheetKey, sha256: s.sha256 })),
      },
    });
    setSessionId(opened.sessionId);
    const missing = new Set(opened.missing);
    const todo = hashed.filter((s) => missing.has(s.sheetKey));
    setSent({ done: 0, of: todo.length });
    for (const [i, s] of todo.entries()) {
      try {
        await api(`/hub/sessions/${opened.sessionId}/sheets/${encodeURIComponent(s.sheetKey)}`, {
          token,
          method: 'PUT',
          bytes: { data: s.data, contentType: 'image/png' },
          headers: { 'x-content-sha256': s.sha256 },
        });
      } catch (err) {
        // A conflicting image is kept for review and named in the batch's problems; anything else stops the send.
        if (!(err instanceof ApiError && err.code === 'HTTP_409')) {
          throw err instanceof ApiError
            ? new ApiError(err.status, err.code, `${s.file.name}: ${err.message}`)
            : err;
        }
      }
      setSent({ done: i + 1, of: todo.length });
    }
    await api(`/hub/sessions/${opened.sessionId}/commit`, { token, method: 'POST' });
    await session.refetch();
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!isPart(batchId)) {
      setError(new ApiError(422, 'BAD_BATCH', 'The batch id takes letters, digits, - and _ only'));
      return;
    }
    if (picked.problem || picked.sheets.length === 0) {
      setError(
        new ApiError(422, 'NO_SHEETS', picked.problem ?? 'Pick the batch’s sheet images first'),
      );
      return;
    }
    setBusy(true);
    send(picked.sheets)
      .catch(setError)
      .finally(() => setBusy(false));
  };

  const s = session.data;
  return (
    <section>
      <h1>Upload a batch</h1>
      <form className="card" onSubmit={onSubmit}>
        <p className="muted">
          Pick a batch’s scanned sheets, one PNG per sheet named by roll number (for example
          R00000003.png). If the connection drops, send the same batch again: only the sheets the
          server has not got are sent. Sample sheets: <code>pnpm sample-sheets</code>.
        </p>
        <label>
          Batch id
          <input value={batchId} onChange={(e) => setBatchId(e.target.value.trim())} />
        </label>
        <label>
          Shift
          <select value={shiftId} onChange={(e) => setShiftId(e.target.value)}>
            {SHIFTS.map((id) => (
              <option key={id}>{id}</option>
            ))}
          </select>
        </label>
        <label>
          Sheet images
          <input
            type="file"
            name="sheets"
            accept="image/png"
            multiple
            onChange={(e) => {
              setFiles([...(e.target.files ?? [])]);
              setSent(null);
            }}
          />
        </label>
        {files.length > 0 && (
          <p className="muted" data-testid="picked">
            {picked.sheets.length} sheets for {EXAM_ID} shift {shiftId}
            {picked.skipped.length > 0 && <> ({picked.skipped.length} other files left out)</>}.
          </p>
        )}
        <button type="submit" disabled={busy}>
          {busy ? 'Sending…' : 'Send the batch'}
        </button>
        {sent && (
          <p className="muted" data-testid="sent">
            Sent {sent.done} of {sent.of} sheets
            {sent.of === 0 && ' (the server already had them all)'}.
          </p>
        )}
        <ErrorText error={error} />
      </form>
      {s && (
        <div className="card" data-testid="batch">
          <h2>
            Batch {s.batchId} · shift {s.shiftId}{' '}
            {s.complete ? (
              <Badge tone="ok">Complete</Badge>
            ) : s.status === 'COMMITTED' && s.pendingCount === 0 ? (
              <Badge tone="bad">Needs attention</Badge>
            ) : (
              <Badge tone="info">{s.status === 'OPEN' ? 'Open' : 'Being read'}</Badge>
            )}
          </h2>
          <p data-testid="batch-progress">
            {s.acceptedCount} of {s.manifestCount} sheets accepted
            {s.pendingCount > 0 && `, ${s.pendingCount} being read`}
            {s.quarantinedCount > 0 && `, ${s.quarantinedCount} set aside`}
            {s.conflictCount > 0 && `, ${s.conflictCount} conflicting`}
            {s.missing.length > 0 && `, ${s.missing.length} not sent yet`}.
          </p>
          {s.problems.length > 0 && (
            <>
              <p className="muted">
                A sheet set aside could not be read (a damaged scan): rescan it and send the new
                image in a new batch. A conflicting sheet was sent before with another image; the
                board reviews it.
              </p>
              <table className="table">
                <thead>
                  <tr>
                    <th>Sheet</th>
                    <th>Problem</th>
                    <th>Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {s.problems.map((p) => (
                    <tr key={p.sheetKey}>
                      <td>{p.sheetKey}</td>
                      <td>{p.problem === 'QUARANTINED' ? 'Set aside' : words(p.problem)}</td>
                      <td>{p.reason ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </div>
      )}
      <ErrorText error={session.error} />
    </section>
  );
}
