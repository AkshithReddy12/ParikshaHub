import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { api } from '../api';
import { useAuth } from '../auth';
import {
  awaitsApproval,
  isDiscarded,
  runBusy,
  runKind,
  runProgress,
  runStatusText,
  shortId,
} from '../controller';
import { when, words } from '../format';
import type { AllocationRun as Run, RunChanges, SeatRef } from '../types';
import { Badge, ErrorText, Loading, useAction, useToken } from '../ui';
import { RUN_TONE } from './AllocationRuns';

/**
 * One allocation run: progress while it is computed, then its summary, and for the controller approve (publish the
 * seats to candidates) or discard. A delta run (relocation, exception resolution) lists each candidate it moves.
 */
export function AllocationRun() {
  const { runId = '' } = useParams();
  const token = useToken();
  const canWrite = useAuth().session?.role === 'CONTROLLER';
  const run = useQuery({
    queryKey: ['run', token, runId],
    queryFn: () => api<Run>(`/admin/allocation/runs/${encodeURIComponent(runId)}`, { token }),
    refetchInterval: (q) => {
      const r = q.state.data;
      // Computing, or approved and still publishing its seats.
      return r && (runBusy(r.status) || (r.status === 'FINALISED' && !r.published)) ? 2_000 : false;
    },
  });
  if (run.isPending) return <Loading what="the run" />;
  if (run.error) return <ErrorText error={run.error} />;
  const r = run.data;
  return (
    <section>
      <p>
        <Link to="/admin/allocation">← All runs</Link>
      </p>
      <h1>
        Run {r.runNo}: {runKind(r)}
      </h1>
      <div className="card">
        <p>
          <Badge tone={isDiscarded(r) ? 'info' : RUN_TONE[r.status]}>{runStatusText(r)}</Badge>{' '}
          <span data-testid="run-progress">{runProgress(r)}</span>
        </p>
        <Explain run={r} />
        {r.error && !isDiscarded(r) && <p className="error">{r.error}</p>}
        <dl>
          <dt>Started</dt>
          <dd>{when(r.createdAt)}</dd>
          <dt>Computed</dt>
          <dd>{when(r.computedAt)}</dd>
          <dt>Finalised</dt>
          <dd>{when(r.finalisedAt)}</dd>
          <dt>Algorithm</dt>
          <dd>{r.algorithmVersion}</dd>
          <dt>Input hash</dt>
          <dd className="hash">{r.snapshotHash ?? '—'}</dd>
          <dt>Result hash</dt>
          <dd className="hash">{r.resultHash ?? '—'}</dd>
        </dl>
      </div>
      {awaitsApproval(r) && canWrite && <Decide run={r} />}
      {r.summary && <Summary run={r} />}
      {r.type === 'DELTA' && !r.verifyOf && r.status !== 'QUEUED' && <Changes runId={r.runId} />}
    </section>
  );
}

function Explain({ run }: { run: Run }) {
  if (isDiscarded(run)) return <p>Discarded and rolled back; the exam can be run again.</p>;
  if (run.verifyOf && run.status === 'COMPUTED') {
    return <p>The recomputation matches the finalised run: same input, same seats.</p>;
  }
  if (run.verifyOf) return null;
  if (run.status === 'COMPUTED') {
    return <p>Computed and waiting for approval. Nothing has reached candidates yet.</p>;
  }
  if (run.status === 'FINALISED') {
    return (
      <p>
        Approved.{' '}
        {run.published
          ? 'Every seat has been published; admit cards follow.'
          : 'Publishing the seats to candidates…'}
      </p>
    );
  }
  return null;
}

function Decide({ run }: { run: Run }) {
  const token = useToken();
  const queries = useQueryClient();
  // One key per decision: an approve that timed out after it was applied, then a discard, is two requests.
  const actions = { approve: useAction(), discard: useAction() };
  const [asked, setAsked] = useState<'approve' | 'discard' | null>(null);
  const action = actions[asked ?? 'approve'];
  const decide = (what: 'approve' | 'discard') =>
    void actions[what]
      .run((key) =>
        api(`/admin/allocation/runs/${run.runId}/${what}`, {
          token,
          method: 'POST',
          headers: { 'idempotency-key': key },
        }).then(() => undefined),
      )
      .then(async (done) => {
        // A failed request keeps the question open, with its error, to try again or go back.
        if (done) setAsked(null);
        await queries.invalidateQueries({ queryKey: ['run', token, run.runId] });
        await queries.invalidateQueries({ queryKey: ['runs', token] });
      });

  return (
    <div className="card">
      <h2>Approve or discard</h2>
      {asked === null ? (
        <div className="row">
          <button type="button" onClick={() => setAsked('approve')}>
            Approve run {run.runNo}
          </button>
          <button type="button" className="danger" onClick={() => setAsked('discard')}>
            Discard run {run.runNo}
          </button>
        </div>
      ) : (
        <>
          <p>
            {asked === 'approve'
              ? `Approving publishes ${run.allocated ?? 0} seats to candidates and starts their admit cards. It cannot be undone.`
              : 'Discarding rolls the run back; the exam can be run again.'}
          </p>
          <div className="row">
            <button
              type="button"
              className={asked === 'discard' ? 'danger' : undefined}
              disabled={action.busy}
              onClick={() => decide(asked)}
            >
              {asked === 'approve' ? 'Yes, approve and publish' : 'Yes, discard it'}
            </button>
            <button type="button" className="link" onClick={() => setAsked(null)}>
              Back
            </button>
          </div>
        </>
      )}
      <ErrorText error={action.error} />
    </div>
  );
}

function Summary({ run }: { run: Run }) {
  const s = run.summary!;
  const rows: [string, number | undefined][] = [
    ['Candidates', s.candidates],
    ['Needing an accessible seat', s.accessibilityCandidates],
    ['Seated', s.allocated],
    ['In their first district', s.byRank.pref1],
    ['In their second district', s.byRank.pref2],
    ['In their third district', s.byRank.pref3],
    ['In a nearby district', s.byRank.nearby],
    ['General seats', s.bySeatKind.GENERAL],
    ['Ground-floor seats', s.bySeatKind.GROUND_FLOOR],
    ['Scribe seats', s.bySeatKind.SCRIBE],
    ['No accessible seat', s.exceptions.NO_ACCESSIBLE_SEAT],
    ['No seat in range', s.exceptions.NO_SEAT_IN_RANGE],
    ['Ground-floor seats given to general', s.releasedGroundFloor],
    ['Same shift, same district', s.byStep?.sameShiftSameDistrict],
    ['Other shift, same district', s.byStep?.otherShiftSameDistrict],
    ['Another preferred district', s.byStep?.otherPreference],
    ['Nearby district', s.byStep?.nearby],
  ];
  return (
    <div className="card">
      <h2>Summary</h2>
      <table className="table" data-testid="run-summary">
        <tbody>
          {rows
            .filter(([, n]) => n !== undefined)
            .map(([label, n]) => (
              <tr key={label}>
                <th>{label}</th>
                <td>{n!.toLocaleString('en-IN')}</td>
              </tr>
            ))}
        </tbody>
      </table>
    </div>
  );
}

const seat = (s: SeatRef | null) => (s ? `${s.centreShiftId} (${words(s.seatKind)})` : 'No seat');

function Changes({ runId }: { runId: string }) {
  const token = useToken();
  const changes = useInfiniteQuery({
    queryKey: ['changes', token, runId],
    initialPageParam: '',
    queryFn: ({ pageParam }) =>
      api<RunChanges>(
        `/admin/allocation/runs/${runId}/changes${pageParam ? `?cursor=${pageParam}` : ''}`,
        { token },
      ),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const items = changes.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <div className="card">
      <h2>Who moves</h2>
      {changes.isPending ? (
        <Loading what="changes" />
      ) : changes.error ? (
        <ErrorText error={changes.error} />
      ) : items.length === 0 ? (
        <p className="muted">No one.</p>
      ) : (
        <table className="table" data-testid="run-changes">
          <thead>
            <tr>
              <th>Candidate</th>
              <th>From</th>
              <th>To</th>
            </tr>
          </thead>
          <tbody>
            {items.map((c) => (
              <tr key={c.candidateId}>
                <td title={c.candidateId}>
                  <Link to={`/admin/notifications?candidateId=${c.candidateId}`}>
                    {shortId(c.candidateId)}
                  </Link>
                </td>
                <td>{seat(c.from)}</td>
                <td>{seat(c.to)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {changes.hasNextPage && (
        <button
          type="button"
          disabled={changes.isFetchingNextPage}
          onClick={() => void changes.fetchNextPage()}
        >
          Show more
        </button>
      )}
    </div>
  );
}
