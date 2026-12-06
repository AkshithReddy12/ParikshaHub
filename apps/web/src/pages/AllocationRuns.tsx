import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { api } from '../api';
import { useAuth } from '../auth';
import {
  isDiscarded,
  runBusy,
  runKind,
  runProgress,
  runStatusText,
  runsToStart,
  shortId,
} from '../controller';
import { DISTRICTS, EXAM_ID } from '../demo';
import { when, words } from '../format';
import type { AllocationExceptions, AllocationRun, RunStatus, SeatUse } from '../types';
import { Badge, ErrorText, Loading, useAction, useToken } from '../ui';

export const RUN_TONE: Record<RunStatus, 'ok' | 'warn' | 'bad' | 'info'> = {
  QUEUED: 'info',
  RUNNING: 'info',
  COMPUTED: 'warn',
  FINALISED: 'ok',
  FAILED: 'bad',
};

export function useRuns() {
  const token = useToken();
  return useQuery({
    queryKey: ['runs', token],
    queryFn: () =>
      api<AllocationRun[]>(`/admin/allocation/runs?examId=${encodeURIComponent(EXAM_ID)}`, {
        token,
      }),
    // A run being computed reports its progress; ask again until none is.
    refetchInterval: (q) => (q.state.data?.some((r) => runBusy(r.status)) ? 2_000 : false),
  });
}

/**
 * Seat allocation (FR-ALLOC): the exam's runs, newest first, with progress. The controller starts a run, then
 * approves or discards it on its own page; the board administrator reads. Below: candidates without a seat, and seat
 * use per centre-shift.
 */
export function AllocationRuns() {
  const runs = useRuns();
  const canWrite = useAuth().session?.role === 'CONTROLLER';
  return (
    <section>
      <h1>Allocation runs</h1>
      <p className="muted">Exam {EXAM_ID}.</p>
      {canWrite && runs.data && <StartRun runs={runs.data} />}
      {runs.isPending ? (
        <Loading what="runs" />
      ) : runs.error ? (
        <ErrorText error={runs.error} />
      ) : runs.data.length === 0 ? (
        <p className="card">No runs yet.</p>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Run</th>
              <th>Kind</th>
              <th>Status</th>
              <th>Progress</th>
              <th>Seated</th>
              <th>Exceptions</th>
              <th>Started</th>
            </tr>
          </thead>
          <tbody>
            {runs.data.map((r) => (
              <tr key={r.runId} data-testid={`run-${r.runNo}`}>
                <td>
                  <Link to={`/admin/allocation/runs/${r.runId}`}>Run {r.runNo}</Link>
                </td>
                <td>{runKind(r)}</td>
                <td>
                  <Badge tone={isDiscarded(r) ? 'info' : RUN_TONE[r.status]}>
                    {runStatusText(r)}
                  </Badge>
                </td>
                <td>{runProgress(r)}</td>
                <td>{r.allocated ?? '—'}</td>
                <td>{r.exceptions ?? '—'}</td>
                <td>{when(r.createdAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <Exceptions />
      <Seats />
    </section>
  );
}

function StartRun({ runs }: { runs: AllocationRun[] }) {
  const token = useToken();
  const queries = useQueryClient();
  // One key per kind of run, so a retry of one is never read as a request for another.
  const actions = {
    base: useAction(),
    resolve: useAction(),
    relocate: useAction(),
    verify: useAction(),
  };
  const [last, setLast] = useState<keyof typeof actions>('base');
  const busy = Object.values(actions).some((a) => a.busy);
  const can = runsToStart(runs);
  const BODY = {
    base: {},
    resolve: { resolveExceptions: true },
    relocate: { relocateCancelled: true },
    verify: { verifyOnly: true },
  } as const;
  const start = (kind: keyof typeof actions) => {
    setLast(kind);
    const body = BODY[kind];
    void actions[kind]
      .run((key) =>
        api('/admin/allocation/runs', {
          token,
          body: { examId: EXAM_ID, ...body },
          headers: { 'idempotency-key': key },
        }).then(() => undefined),
      )
      .then(() => queries.invalidateQueries({ queryKey: ['runs', token] }));
  };

  return (
    <div className="card">
      <h2>Start a run</h2>
      <div className="row">
        {can.base && (
          <button type="button" disabled={busy} onClick={() => start('base')}>
            Start the base run
          </button>
        )}
        {can.resolve && (
          <button type="button" disabled={busy} onClick={() => start('resolve')}>
            Seat the exceptions
          </button>
        )}
        {can.relocate && (
          <button type="button" disabled={busy} onClick={() => start('relocate')}>
            Relocate from cancelled centres
          </button>
        )}
        {can.verify && (
          <button type="button" disabled={busy} onClick={() => start('verify')}>
            Verify the base run
          </button>
        )}
      </div>
      <p className="muted">
        A run is computed from a frozen copy of the applications and seats, then waits for your
        approval: nothing reaches candidates until you approve it. A verification recomputes the
        base run and compares the result.
      </p>
      <ErrorText error={actions[last].error} />
    </div>
  );
}

function Exceptions() {
  const token = useToken();
  const exceptions = useQuery({
    queryKey: ['exceptions', token],
    queryFn: () =>
      api<AllocationExceptions>(
        `/admin/allocation/exceptions?examId=${encodeURIComponent(EXAM_ID)}`,
        { token },
      ),
  });
  return (
    <div className="card">
      <h2>Candidates without a seat</h2>
      {exceptions.isPending ? (
        <Loading what="exceptions" />
      ) : exceptions.error ? (
        <ErrorText error={exceptions.error} />
      ) : exceptions.data.items.length === 0 ? (
        <p className="muted">None.</p>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Candidate</th>
              <th>Reason</th>
              <th>Districts</th>
              <th>Needs</th>
            </tr>
          </thead>
          <tbody>
            {exceptions.data.items.map((e) => (
              <tr key={`${e.candidateId}:${e.runId}`}>
                <td title={e.candidateId}>
                  <Link to={`/admin/notifications?candidateId=${e.candidateId}`}>
                    {shortId(e.candidateId)}
                  </Link>
                </td>
                <td>{words(e.reason)}</td>
                <td>{e.districtPrefs?.join(', ') ?? '—'}</td>
                <td>{e.needsScribe ? 'Scribe' : e.needsGroundFloor ? 'Ground floor' : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {exceptions.data?.nextCursor && (
        <p className="muted">Showing the first {exceptions.data.items.length}.</p>
      )}
    </div>
  );
}

function Seats() {
  const token = useToken();
  const [district, setDistrict] = useState('D01');
  const seats = useQuery({
    queryKey: ['seats', token, district],
    queryFn: () =>
      api<SeatUse[]>(
        `/admin/allocation/seats?examId=${encodeURIComponent(EXAM_ID)}&district=${encodeURIComponent(district)}`,
        { token },
      ),
  });
  return (
    <div className="card">
      <h2>Seats used</h2>
      <label>
        District{' '}
        <select name="seatsDistrict" value={district} onChange={(e) => setDistrict(e.target.value)}>
          {DISTRICTS.map((d) => (
            <option key={d.code} value={d.code}>
              {d.code} · {d.name}
            </option>
          ))}
        </select>
      </label>
      {seats.isPending ? (
        <Loading what="seats" />
      ) : seats.error ? (
        <ErrorText error={seats.error} />
      ) : seats.data.length === 0 ? (
        <p className="muted">No centre-shifts in {district} yet.</p>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Centre-shift</th>
              <th>General</th>
              <th>Ground floor</th>
              <th>Scribes</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {seats.data.map((s) => (
              <tr key={s.centreShiftId}>
                <td>{s.centreShiftId}</td>
                <td>
                  {s.used.general} / {s.capacity.general}
                </td>
                <td>
                  {s.used.groundFloor} / {s.capacity.groundFloor}
                  {s.used.releasedGroundFloorToGeneral > 0 &&
                    ` (${s.used.releasedGroundFloorToGeneral} given to general)`}
                </td>
                <td>
                  {s.used.scribe} / {s.capacity.scribe}
                </td>
                <td>
                  <Badge tone={s.status === 'ACTIVE' ? 'ok' : 'bad'}>{words(s.status)}</Badge>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
