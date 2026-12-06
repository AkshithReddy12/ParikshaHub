/** Pure helpers for the controller's screens (allocation runs, admit-card release). */
import type { AllocationRun, CardProgress, RunStatus } from './types';

/** What kind of run it is, in words: the API tells them apart by type, algorithm version and verifyOf. */
export function runKind(
  run: Pick<AllocationRun, 'type' | 'algorithmVersion' | 'verifyOf'>,
): string {
  if (run.verifyOf) return 'Verification';
  if (run.type === 'BASE') return 'Base run';
  if (run.algorithmVersion.startsWith('relocate')) return 'Relocation';
  if (run.algorithmVersion.startsWith('resolve')) return 'Exception resolution';
  return 'Delta run';
}

/** Still being computed: the page asks again until it is not. */
export const runBusy = (status: RunStatus): boolean => status === 'QUEUED' || status === 'RUNNING';

/** Progress of a run as "1,234 of 5,000 (25%)", or what it is waiting for. */
export function runProgress(run: Pick<AllocationRun, 'status' | 'written' | 'total'>): string {
  if (run.status === 'QUEUED') return 'Waiting for a worker';
  if (run.total === null || run.total === 0)
    return run.status === 'RUNNING' ? 'Freezing the input' : '—';
  const pct = Math.floor((run.written / run.total) * 100);
  return `${run.written.toLocaleString('en-IN')} of ${run.total.toLocaleString('en-IN')} (${pct}%)`;
}

/** The exam's base run: the one that is not a verification and has not failed. */
export const baseRun = (runs: readonly AllocationRun[]): AllocationRun | undefined =>
  runs.find((r) => r.type === 'BASE' && !r.verifyOf && r.status !== 'FAILED');

/**
 * Which runs the controller may start now, as allocation allows them (services/allocation/src/app.ts requestRun):
 * a base run when there is none; once it is finalised, a relocation run, a verification, and a resolution run while
 * no other delta run waits to be approved or discarded. The service has the last word.
 */
export function runsToStart(runs: readonly AllocationRun[]) {
  const base = baseRun(runs);
  const finalised = base?.status === 'FINALISED';
  const openDelta = runs.some(
    (r) => r.type === 'DELTA' && !r.verifyOf && (runBusy(r.status) || r.status === 'COMPUTED'),
  );
  return { base: !base, resolve: finalised && !openDelta, relocate: finalised, verify: finalised };
}

/** A computed run waiting for the controller: not a verification, which is only ever compared. */
export const awaitsApproval = (run: Pick<AllocationRun, 'status' | 'verifyOf'>): boolean =>
  run.status === 'COMPUTED' && !run.verifyOf;

/**
 * Cards drawn so far, whether the release is still drawing (a card waiting or being drawn, or a release whose jobs
 * are not made yet), and how many seated candidates have no card and none on the way: shown as a number, not polled
 * for, since some never get one (a seat withdrawn, a venue not yet known).
 */
export function cardsDone(p: CardProgress): { ready: number; working: boolean; missing: number } {
  const ready = p.cards.READY ?? 0;
  const inFlight = (p.cards.PENDING ?? 0) + (p.cards.QUEUED ?? 0) + (p.cards.GENERATING ?? 0);
  const anyCard = Object.values(p.cards).some((n) => (n ?? 0) > 0);
  const working = p.releasedAt !== null && (inFlight > 0 || (!anyCard && p.seated > 0));
  return { ready, working, missing: Math.max(0, p.seated - ready - p.failed - inFlight) };
}

/** A candidate id shortened for a table (the full id is in the link and the title). */
export const shortId = (id: string): string => id.slice(0, 8);

/** A discarded run is FAILED with a DISCARDED error: a decision, not a fault. */
export const isDiscarded = (run: Pick<AllocationRun, 'status' | 'error'>): boolean =>
  run.status === 'FAILED' && (run.error ?? '').startsWith('DISCARDED');

/** The run's status in words, with a discarded run called that. */
export const runStatusText = (run: Pick<AllocationRun, 'status' | 'error'>): string =>
  isDiscarded(run) ? 'Discarded' : run.status.charAt(0) + run.status.slice(1).toLowerCase();
