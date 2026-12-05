import { and, asc, eq, isNull, lte } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { Logger } from 'pino';
import type { Clock } from '../clock.js';
import type { Database } from '../db.js';
import { currentTrace, newTrace, runWithTrace } from '../trace.js';
import type { Outbox, Tx } from './outbox.js';
import { scheduledJob } from './tables.js';

export interface ScheduledJob<P> {
  /** Job message type, e.g. 'QueryOrderStatus'. */
  readonly jobType: string;
  /** Work queue it is released to. */
  readonly queue: string;
  /** Scheduling the same key again is a no-op, e.g. 'reconcile:order:<id>:2'. */
  readonly dedupKey: string;
  readonly payload: P;
  /** Platform time at which the job may be released. */
  readonly dueAt: Date;
}

export interface SchedulerOptions {
  readonly database: Database<Record<string, unknown>>;
  readonly outbox: Outbox;
  readonly clock: Clock;
  readonly logger?: Logger;
  readonly batchSize?: number;
  /** How often to look for due jobs. Default 1 s. */
  readonly pollMs?: number;
}

/**
 * Delayed work on the platform clock (ADR-006, data-model.md §0 `scheduled_job`). `schedule()` writes a row in the
 * caller's transaction; `releaseDue()` moves due rows into the outbox as jobs, in one transaction with
 * `FOR UPDATE SKIP LOCKED`, so any number of replicas release each job exactly once and never before its due time.
 */
export class Scheduler {
  readonly #options: SchedulerOptions;
  #timer: NodeJS.Timeout | undefined;
  #running: Promise<unknown> | undefined;

  constructor(options: SchedulerOptions) {
    this.#options = options;
  }

  /** Returns false when a job with the same dedup key already exists. */
  async schedule<P>(tx: Tx, job: ScheduledJob<P>): Promise<boolean> {
    const inserted = await tx
      .insert(scheduledJob)
      .values({
        id: uuidv7(),
        jobType: job.jobType,
        jobQueue: job.queue,
        dedupKey: job.dedupKey,
        payload: job.payload,
        dueAt: job.dueAt,
        traceId: (currentTrace() ?? newTrace()).traceId,
      })
      .onConflictDoNothing({ target: scheduledJob.dedupKey })
      .returning({ id: scheduledJob.id });
    return inserted.length > 0;
  }

  /** Releases the jobs due now (platform clock). Returns how many. */
  async releaseDue(): Promise<number> {
    const { database, outbox, clock } = this.#options;
    return database.db.transaction(async (tx) => {
      const now = clock.now();
      const due = await tx
        .select()
        .from(scheduledJob)
        .where(and(isNull(scheduledJob.releasedAt), lte(scheduledJob.dueAt, now)))
        .orderBy(asc(scheduledJob.dueAt))
        .limit(this.#options.batchSize ?? 100)
        .for('update', { skipLocked: true });
      for (const job of due) {
        // The job carries the trace of whatever scheduled it.
        await runWithTrace({ traceId: job.traceId, spanId: newTrace().spanId, flags: 1 }, () =>
          outbox.addJob(tx, job.jobQueue, {
            type: job.jobType,
            schemaVersion: '1.0',
            aggregate: { type: 'ScheduledJob', id: job.dedupKey, version: 1 },
            payload: job.payload,
          }),
        );
        await tx.update(scheduledJob).set({ releasedAt: now }).where(eq(scheduledJob.id, job.id));
      }
      return due.length;
    });
  }

  /** Polls for due jobs until `stop()`. */
  start(): void {
    if (this.#timer) return;
    const tick = (): void => {
      this.#running = this.releaseDue()
        .catch((err: unknown) =>
          this.#options.logger?.warn({ err }, 'releasing scheduled jobs failed'),
        )
        .finally(() => {
          if (this.#timer) this.#timer = setTimeout(tick, this.#options.pollMs ?? 1000);
        });
    };
    this.#timer = setTimeout(tick, 0);
  }

  async stop(): Promise<void> {
    const timer = this.#timer;
    this.#timer = undefined;
    clearTimeout(timer);
    await this.#running;
  }
}
