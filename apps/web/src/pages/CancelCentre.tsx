import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api, ApiError } from '../api';
import { fromLocalInput } from '../setup';
import type { CancelResult, District } from '../types';
import { Badge, ErrorText, Loading, useAction, useToken } from '../ui';
import { useCentres } from './ExamSetup';

/**
 * Cancel a centre, or some of its shifts (FR-CENT-003, Scenario 3). Cancelling is final. The catalog publishes it,
 * allocation moves the candidates seated there in a relocation run, and their admit cards are drawn again.
 */
export function CancelCentre() {
  const token = useToken();
  const queries = useQueryClient();
  const districts = useQuery({
    queryKey: ['districts', token],
    queryFn: () => api<District[]>('/admin/catalog/districts', { token }),
  });
  const [district, setDistrict] = useState('D01');
  const centres = useCentres(district);
  const [centreCode, setCentreCode] = useState('');
  const centre = centres.data?.find((c) => c.code === centreCode);
  const [picked, setPicked] = useState<string[]>([]);
  const [reason, setReason] = useState('');
  const [effective, setEffective] = useState('');
  const [sure, setSure] = useState(false);
  const [result, setResult] = useState<CancelResult | null>(null);
  const action = useAction();

  const chooseCentre = (code: string) => {
    setCentreCode(code);
    setPicked([]);
    setSure(false);
    setResult(null);
    action.setError(null);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!centre || picked.length === 0) return;
    const effectiveAt = fromLocalInput(effective);
    if (effective && !effectiveAt) {
      action.setError(
        new ApiError(422, 'FORM', 'The time it became unusable is not a valid time.'),
      );
      return;
    }
    let answer: CancelResult | null = null;
    const done = await action.run((key) =>
      api<CancelResult>(`/admin/centres/${encodeURIComponent(centre.code)}/cancel`, {
        token,
        body: {
          // All of the centre's shifts are sent as "every shift" so a shift added later is not left out by accident.
          ...(picked.length < centre.shifts.length ? { shiftIds: picked } : {}),
          reason: reason.trim(),
          ...(effectiveAt ? { effectiveAt } : {}),
        },
        headers: { 'idempotency-key': key },
      }).then((r) => void (answer = r)),
    );
    if (done) {
      setResult(answer);
      setPicked([]);
      setSure(false);
      await queries.invalidateQueries({ queryKey: ['centres', token] });
    }
  };

  return (
    <section>
      <h1>Cancel a centre</h1>
      <p className="muted">
        When a centre cannot be used (a flood, a building failure), cancel it or some of its shifts.
        This cannot be undone. Candidates seated there are moved by a relocation run, to a centre in
        their preferred or a nearby district, and get a new admit card.
      </p>
      <form className="form wide card" onSubmit={(e) => void submit(e)}>
        <div className="grid">
          <label>
            District
            <select
              name="district"
              value={district}
              onChange={(e) => {
                setDistrict(e.target.value);
                chooseCentre('');
              }}
            >
              {(districts.data ?? []).map((d) => (
                <option key={d.code} value={d.code}>
                  {d.code} · {d.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Centre
            <select
              name="centre"
              value={centreCode}
              onChange={(e) => chooseCentre(e.target.value)}
              required
            >
              <option value="">Choose…</option>
              {(centres.data ?? []).map((c) => (
                <option key={c.code} value={c.code}>
                  {c.code} · {c.name}
                </option>
              ))}
            </select>
          </label>
        </div>
        {centres.isPending && district && <Loading what="centres" />}
        <ErrorText error={centres.error} />

        {centre && (
          <>
            <p>
              <strong>{centre.name}</strong>, {centre.address}
            </p>
            <div className="checks" role="group" aria-label="Shifts to cancel">
              {centre.shifts.map((s) =>
                s.status === 'CANCELLED' ? (
                  <span key={s.shiftId} className="check">
                    {s.shiftId} <Badge tone="bad">Cancelled</Badge>
                  </span>
                ) : (
                  <label key={s.shiftId} className="check">
                    <input
                      type="checkbox"
                      name="shift"
                      value={s.shiftId}
                      checked={picked.includes(s.shiftId)}
                      onChange={(e) =>
                        setPicked((p) =>
                          e.target.checked ? [...p, s.shiftId] : p.filter((x) => x !== s.shiftId),
                        )
                      }
                    />
                    {s.shiftId} ({s.generalSeats + s.groundFloorSeats} seats)
                  </label>
                ),
              )}
            </div>
            <div className="grid">
              <label>
                Reason
                <input
                  name="reason"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  maxLength={500}
                  required
                />
              </label>
              <label>
                Unusable since (optional, not in the future)
                <input
                  type="datetime-local"
                  name="effectiveAt"
                  value={effective}
                  onChange={(e) => setEffective(e.target.value)}
                />
              </label>
            </div>
            <label className="check">
              <input
                type="checkbox"
                name="sure"
                checked={sure}
                onChange={(e) => setSure(e.target.checked)}
              />
              I understand that cancelling cannot be undone
            </label>
            <ErrorText error={action.error} />
            <div>
              <button
                type="submit"
                className="danger"
                disabled={action.busy || picked.length === 0 || !sure || !reason.trim()}
              >
                {action.busy
                  ? 'Cancelling…'
                  : `Cancel ${picked.length} shift${picked.length === 1 ? '' : 's'}`}
              </button>
            </div>
          </>
        )}
      </form>

      {result && (
        <div className="card result ok" role="status">
          <p className="verdict">
            {result.cancelled.length
              ? `Cancelled ${result.cancelled.join(', ')}.`
              : 'Nothing new to cancel.'}
            {result.alreadyCancelled.length > 0 &&
              ` Already cancelled: ${result.alreadyCancelled.join(', ')}.`}
          </p>
          {result.cancelled.length > 0 && (
            <p>
              Allocation now moves the candidates seated there in a relocation run; the exam
              controller sees it under allocation runs, and each moved candidate gets a new admit
              card and one notification.
            </p>
          )}
        </div>
      )}
    </section>
  );
}
