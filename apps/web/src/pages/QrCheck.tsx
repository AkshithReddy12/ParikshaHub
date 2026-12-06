import { useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useNavigate, useParams } from 'react-router';
import { api, describeError } from '../api';
import { STATUS_TEXT, tokenFrom, type QrCheckResult } from '../qr';

/**
 * The public admit-card check (FR-CARD-010): paste the text of the card's QR code (or open /check/{token}) to see
 * whether it is the current card. No login; shows only a masked name, centre and shift.
 */
export function QrCheck() {
  const params = useParams();
  const navigate = useNavigate();
  const token = params.token ? tokenFrom(params.token) : null;
  const [text, setText] = useState(params.token ?? '');
  const [invalid, setInvalid] = useState(false);

  const check = useQuery({
    queryKey: ['qr', token],
    queryFn: () => api<QrCheckResult>(`/public/qr/${encodeURIComponent(token!)}`),
    enabled: token !== null,
    staleTime: 0,
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const t = tokenFrom(text);
    setInvalid(t === null);
    if (t) {
      if (t === token) void check.refetch();
      else void navigate(`/check/${t}`);
    }
  };

  const result = check.data;
  return (
    <section className="narrow">
      <h1>Admit card check</h1>
      <p className="muted">
        For invigilators and anyone checking a card at the centre. Scan the QR code on the card and
        paste what it reads (it starts with <code>PHCARD1:</code>).
      </p>
      <form className="card form" onSubmit={submit}>
        <label>
          QR code text
          <input
            name="token"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="PHCARD1:…"
            autoComplete="off"
            spellCheck={false}
            required
          />
        </label>
        {invalid && (
          <p className="error" role="alert">
            That is not an admit card code.
          </p>
        )}
        <button type="submit">Check</button>
      </form>
      {params.token && token === null && (
        <p className="error" role="alert">
          That is not an admit card code.
        </p>
      )}
      {check.isFetching && <p className="muted">Checking…</p>}
      {check.error && (
        <p className="error" role="alert">
          {describeError(check.error)}
        </p>
      )}
      {result && !check.isFetching && (
        <div className={`card result ${result.valid ? 'ok' : 'bad'}`} data-testid="qr-result">
          <p className="verdict">{STATUS_TEXT[result.status]}</p>
          {result.status !== 'UNKNOWN' && (
            <dl>
              {result.maskedName && (
                <>
                  <dt>Name</dt>
                  <dd>{result.maskedName}</dd>
                </>
              )}
              {result.centre && (
                <>
                  <dt>Centre</dt>
                  <dd>{result.centre}</dd>
                </>
              )}
              {result.shift && (
                <>
                  <dt>Shift</dt>
                  <dd>{result.shift}</dd>
                </>
              )}
              {result.cardVersion !== undefined && (
                <>
                  <dt>Card version</dt>
                  <dd>{result.cardVersion}</dd>
                </>
              )}
            </dl>
          )}
          <p className="muted small">
            Match the photo-ID the candidate shows against this name before letting them in.
          </p>
        </div>
      )}
    </section>
  );
}
