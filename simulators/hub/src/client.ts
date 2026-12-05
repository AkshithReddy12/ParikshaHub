import type { Batch } from './batch.js';

/** The session as the scanning service reports it (openapi.yaml UploadSession). */
export interface UploadSession {
  readonly sessionId: string;
  readonly hubId: string;
  readonly batchId: string;
  readonly status: 'OPEN' | 'COMMITTED';
  readonly manifestCount: number;
  readonly counts: Record<string, number>;
  readonly missing: readonly string[];
  /** Every entry's sheet is ACCEPTED; COMMITTED alone only means nothing is missing. */
  readonly complete: boolean;
  /** Sheets that keep the batch from complete: QUARANTINED (send a rescan) or CONFLICT (review). */
  readonly problems: readonly {
    sheetKey: string;
    problem: 'QUARANTINED' | 'CONFLICT';
    reason?: string;
  }[];
}

/** Thrown when the simulated connection drops (`cutAfter`): the sheets sent so far stay sent. */
export class UploadCut extends Error {
  constructor(readonly sent: number) {
    super(`upload cut after ${sent} sheets`);
  }
}

export interface UploadResult {
  readonly session: UploadSession;
  /** Sheets PUT in this call, by HTTP status (201 new, 200 already there, 409 conflict). */
  readonly statuses: Record<number, number>;
}

/**
 * A scanning hub talking to the API: open (or reopen) the batch's session, upload only what the session says is
 * missing, then commit. `cutAfter` drops the connection after that many uploads, as a flaky hub link would.
 */
export class HubClient {
  constructor(
    private readonly baseUrl: string,
    private readonly headers: Record<string, string>,
  ) {}

  async #call<T>(path: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: { ...this.headers, ...(init.headers as Record<string, string> | undefined) },
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
  }

  open(batch: Batch) {
    return this.#call<UploadSession>('/hub/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        batchId: batch.batchId,
        examId: batch.examId,
        shiftId: batch.shiftId,
        sheets: batch.sheets.map((s) => ({ sheetKey: s.sheetKey, sha256: s.sha256 })),
      }),
    });
  }

  session(sessionId: string) {
    return this.#call<UploadSession>(`/hub/sessions/${sessionId}`);
  }

  putSheet(sessionId: string, key: string, bytes: Buffer, sha256: string) {
    return this.#call<Record<string, unknown>>(
      `/hub/sessions/${sessionId}/sheets/${encodeURIComponent(key)}`,
      {
        method: 'PUT',
        headers: { 'content-type': 'image/png', 'x-content-sha256': sha256 },
        body: new Uint8Array(bytes),
      },
    );
  }

  commit(sessionId: string) {
    return this.#call<UploadSession>(`/hub/sessions/${sessionId}/commit`, { method: 'POST' });
  }

  /** Uploads what is still missing and commits. Throws UploadCut after `cutAfter` sheets, before committing. */
  async upload(batch: Batch, options: { cutAfter?: number } = {}): Promise<UploadResult> {
    const opened = await this.open(batch);
    if (opened.status !== 200 && opened.status !== 201) {
      throw new Error(`open failed: ${opened.status} ${JSON.stringify(opened.body)}`);
    }
    const { sessionId } = opened.body;
    const missing = new Set(opened.body.missing);
    const statuses: Record<number, number> = {};
    let sent = 0;
    for (const sheet of batch.sheets) {
      if (!missing.has(sheet.sheetKey)) continue;
      if (options.cutAfter !== undefined && sent >= options.cutAfter) throw new UploadCut(sent);
      const put = await this.putSheet(sessionId, sheet.sheetKey, sheet.bytes, sheet.sha256);
      statuses[put.status] = (statuses[put.status] ?? 0) + 1;
      sent++;
    }
    const committed = await this.commit(sessionId);
    if (committed.status !== 200) {
      throw new Error(`commit failed: ${committed.status} ${JSON.stringify(committed.body)}`);
    }
    return { session: committed.body, statuses };
  }
}
