import { describe, expect, it } from 'vitest';
import { ApiError, describeError, toApiError } from './api';
import { changedQuestions, keyText, nextKeyStatuses, parseKey, pickSheets, sheetOf } from './hub';
import { tokenFrom } from './qr';
import { MENU, ROLES, isRole } from './roles';
import { readSession } from './session';
import type { AllocationRun, CardProgress } from './types';

const TOKEN = 'a'.repeat(40) + '-_9';

describe('web helpers', () => {
  it('reads the token from what an admit card QR code holds', () => {
    expect(tokenFrom(`PHCARD1:${TOKEN}`)).toBe(TOKEN);
    expect(tokenFrom(`  ${TOKEN}\n`)).toBe(TOKEN);
    expect(tokenFrom('PHCARD1:short')).toBeNull();
    expect(tokenFrom(`${TOKEN}x`)).toBeNull();
    expect(tokenFrom('PHCARD1:../../admin')).toBeNull();
  });

  it("turns the API's error body into a message, and anything else into a generic one", () => {
    const e = toApiError(409, {
      error: { code: 'USERNAME_TAKEN', message: 'That username is taken' },
    });
    expect(e).toMatchObject({
      status: 409,
      code: 'USERNAME_TAKEN',
      message: 'That username is taken',
    });
    expect(toApiError(502, '<html>')).toMatchObject({ code: 'HTTP_502' });
    expect(describeError(new ApiError(429, 'RATE_LIMITED', 'x'))).toMatch(/Wait a minute/);
    expect(describeError(new TypeError('fetch failed'))).toMatch(/Cannot reach/);
  });

  it('keeps a stored session only while it is well formed and unexpired', () => {
    const now = Date.parse('2027-01-01T10:00:00Z');
    const stored = (s: object) => JSON.stringify(s);
    const ok = {
      token: 't',
      role: 'CONTROLLER',
      username: 'demo.controller',
      expiresAt: '2027-01-01T10:30:00Z',
    };
    expect(readSession(stored(ok), now)).toEqual(ok);
    expect(readSession(stored({ ...ok, expiresAt: '2027-01-01T09:59:59Z' }), now)).toBeNull();
    expect(readSession(stored({ ...ok, role: 'ROOT' }), now)).toBeNull();
    expect(readSession('{not json', now)).toBeNull();
    expect(readSession(null, now)).toBeNull();
  });

  it('has a menu for every role the gateway issues, with no route listed twice', () => {
    for (const role of ROLES) {
      expect(isRole(role)).toBe(true);
      const routes = MENU[role].map((m) => m.to);
      expect(new Set(routes).size).toBe(routes.length);
    }
    expect(isRole('candidate')).toBe(false);
  });
});

describe('candidate helpers', () => {
  it('asks for the documents a declaration needs, as the application service checks', async () => {
    const { documentsNeeded } = await import('./demo');
    const codes = (c: string, a: boolean) => documentsNeeded(c, a).map((d) => d.code);
    expect(codes('GEN', false)).toEqual(['MARKS_10TH', 'PHOTO_ID']);
    expect(codes('SC', false)).toEqual(['MARKS_10TH', 'PHOTO_ID', 'CASTE']);
    expect(codes('GEN', true)).toEqual(['MARKS_10TH', 'PHOTO_ID', 'DISABILITY']);
  });

  it('refuses a file of the wrong type or size before uploading it', async () => {
    const { checkFile } = await import('./upload');
    const f = (type: string, size: number) => new File([new Uint8Array(size)], 'f', { type });
    expect(checkFile(f('image/png', 10), 'PHOTO')).toBeNull();
    expect(checkFile(f('application/pdf', 10), 'PHOTO')).toMatch(/JPEG or PNG/);
    expect(checkFile(f('application/pdf', 10), 'DOCUMENT')).toBeNull();
    expect(checkFile(f('image/gif', 10), 'DOCUMENT')).toMatch(/PDF, JPEG or PNG/);
    expect(checkFile(f('image/png', 0), 'SIGNATURE')).toMatch(/empty/);
    expect(checkFile(f('image/png', 2 * 1024 * 1024 + 1), 'PHOTO')).toMatch(/2 MB/);
  });

  it('formats money and codes', async () => {
    const { rupees, words } = await import('./format');
    expect(rupees(50_000)).toBe('₹500.00');
    expect(words('SEAT_CHANGED')).toBe('Seat changed');
  });

  it('hashes like the server does', async () => {
    const { sha256Hex } = await import('./upload');
    expect(await sha256Hex(new TextEncoder().encode('abc').buffer)).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});

describe('exam setup checks (as the catalog checks them)', () => {
  it('holds seats per shift to 200..1,200 and scribes to the ground floor', async () => {
    const { capacityProblem } = await import('./setup');
    const seats = (generalSeats: number, groundFloorSeats: number, scribeSlots: number) =>
      capacityProblem({ generalSeats, groundFloorSeats, scribeSlots });
    expect(seats(400, 100, 10)).toBeNull();
    expect(seats(100, 100, 0)).toBeNull();
    expect(seats(1_100, 100, 100)).toBeNull();
    expect(seats(100, 99, 0)).toMatch(/200 to 1200 \(now 199\)/);
    expect(seats(1_101, 100, 0)).toMatch(/now 1201/);
    expect(seats(400, 10, 11)).toMatch(/Scribe slots/);
    expect(seats(400.5, 100, 0)).toMatch(/whole numbers/);
    expect(seats(Number.NaN, 100, 0)).toMatch(/whole numbers/);
  });

  it('reads nearby districts and refuses unknown, itself and repeats', async () => {
    const { nearbyProblem, parseCodes } = await import('./setup');
    expect(parseCodes(' d02, D03  d04,,')).toEqual(['D02', 'D03', 'D04']);
    const known = ['D01', 'D02', 'D03'];
    expect(nearbyProblem('D01', ['D02', 'D03'], known)).toBeNull();
    expect(nearbyProblem('D01', [], known)).toBeNull();
    expect(nearbyProblem('D01', ['D09'], known)).toMatch(/Unknown district D09/);
    expect(nearbyProblem('D01', ['D01'], known)).toMatch(/near itself/);
    expect(nearbyProblem('D01', ['D02', 'D02'], known)).toMatch(/twice/);
  });

  it('checks codes and the order of a shift’s times', async () => {
    const { isCode, shiftTimesProblem } = await import('./setup');
    expect(isCode('C0101')).toBe(true);
    expect(isCode('c0101')).toBe(false);
    expect(isCode('')).toBe(false);
    const t = (reportingAt: string, gateClosesAt: string, startsAt: string) =>
      shiftTimesProblem({ reportingAt, gateClosesAt, startsAt });
    expect(t('2027-03-14T03:00:00Z', '2027-03-14T03:45:00Z', '2027-03-14T04:00:00Z')).toBeNull();
    expect(t('2027-03-14T03:00:00Z', '2027-03-14T04:00:00Z', '2027-03-14T04:00:00Z')).toBeNull();
    expect(t('2027-03-14T03:45:00Z', '2027-03-14T03:45:00Z', '2027-03-14T04:00:00Z')).toMatch(
      /Reporting/,
    );
    expect(t('2027-03-14T03:00:00Z', '2027-03-14T04:30:00Z', '2027-03-14T04:00:00Z')).toMatch(
      /gate/,
    );
    expect(t('', '2027-03-14T04:30:00Z', '2027-03-14T04:00:00Z')).toMatch(/all three/);
  });

  it('round-trips a time through the datetime-local input', async () => {
    const { fromLocalInput, toLocalInput } = await import('./setup');
    const iso = '2027-03-14T04:00:00.000Z';
    expect(fromLocalInput(toLocalInput(iso))).toBe(iso);
    expect(fromLocalInput('')).toBeNull();
    expect(fromLocalInput('not a time')).toBeNull();
  });
});

describe('centre cancellation request', () => {
  it('always names the ticked shifts, even when they are all of them', async () => {
    const { cancelBody } = await import('./setup');
    // Every shift the page listed is ticked: still the list, never "every shift" (which would take one added since).
    expect(cancelBody(['S3', 'S1', 'S2'], '  Flooded  ', null)).toEqual({
      shiftIds: ['S1', 'S2', 'S3'],
      reason: 'Flooded',
    });
    expect(cancelBody(['S2'], 'Flooded', '2027-03-11T04:00:00.000Z')).toEqual({
      shiftIds: ['S2'],
      reason: 'Flooded',
      effectiveAt: '2027-03-11T04:00:00.000Z',
    });
  });

  it('names the shifts in the button', async () => {
    const { listed } = await import('./setup');
    expect(listed(['S1'])).toBe('S1');
    expect(listed(['S1', 'S3'])).toBe('S1 and S3');
    expect(listed(['S1', 'S2', 'S3'])).toBe('S1, S2 and S3');
  });
});

describe('controller helpers', () => {
  const run = (over: Partial<AllocationRun>): AllocationRun => ({
    runId: crypto.randomUUID(),
    examId: 'EXAM-2026',
    runNo: 1,
    type: 'BASE',
    status: 'FINALISED',
    parentRunId: null,
    verifyOf: null,
    snapshotHash: null,
    algorithmVersion: 'base-1',
    resultHash: null,
    total: 10,
    written: 10,
    allocated: 10,
    exceptions: 0,
    summary: null,
    published: true,
    error: null,
    createdAt: '2026-12-06T10:00:00Z',
    computedAt: null,
    finalisedAt: null,
    ...over,
  });

  it('names each kind of run', async () => {
    const { runKind } = await import('./controller');
    expect(runKind(run({}))).toBe('Base run');
    expect(runKind(run({ verifyOf: 'x' }))).toBe('Verification');
    expect(runKind(run({ type: 'DELTA', algorithmVersion: 'resolve-1' }))).toBe(
      'Exception resolution',
    );
    expect(runKind(run({ type: 'DELTA', algorithmVersion: 'relocate-1' }))).toBe('Relocation');
  });

  it('offers the runs allocation would accept', async () => {
    const { runsToStart } = await import('./controller');
    const none = { base: false, resolve: false, relocate: false, verify: false };
    expect(runsToStart([])).toEqual({ ...none, base: true });
    // A failed base run does not count: the exam can be run again.
    expect(runsToStart([run({ status: 'FAILED' })])).toEqual({ ...none, base: true });
    expect(runsToStart([run({ status: 'COMPUTED' })])).toEqual(none);
    const finalised = run({});
    expect(runsToStart([finalised])).toEqual({
      base: false,
      resolve: true,
      relocate: true,
      verify: true,
    });
    // A delta run waiting for approval blocks another resolution run; a verification never does.
    const open = run({ type: 'DELTA', algorithmVersion: 'resolve-1', status: 'COMPUTED' });
    expect(runsToStart([open, finalised]).resolve).toBe(false);
    const verify = run({ verifyOf: finalised.runId, status: 'COMPUTED' });
    expect(runsToStart([verify, finalised]).resolve).toBe(true);
  });

  it('reads progress, approval and discards', async () => {
    const { awaitsApproval, runProgress, runStatusText } = await import('./controller');
    expect(runProgress(run({ status: 'QUEUED', total: null, written: 0 }))).toBe(
      'Waiting for a worker',
    );
    expect(runProgress(run({ status: 'RUNNING', total: null, written: 0 }))).toBe(
      'Freezing the input',
    );
    expect(runProgress(run({ status: 'RUNNING', total: 4_000, written: 1_000 }))).toBe(
      '1,000 of 4,000 (25%)',
    );
    expect(awaitsApproval(run({ status: 'COMPUTED' }))).toBe(true);
    expect(awaitsApproval(run({ status: 'COMPUTED', verifyOf: 'x' }))).toBe(false);
    expect(runStatusText(run({ status: 'FAILED', error: 'DISCARDED: by someone' }))).toBe(
      'Discarded',
    );
    expect(runStatusText(run({ status: 'FAILED', error: 'RESULT_HASH_MISMATCH' }))).toBe('Failed');
  });

  it('knows when a card release is still drawing cards', async () => {
    const { cardsDone } = await import('./controller');
    const p = (over: Partial<CardProgress>) => ({
      examId: 'EXAM-2026',
      releasedAt: '2026-12-06T10:00:00Z',
      seated: 3,
      failed: 0,
      cards: {},
      ...over,
    });
    expect(cardsDone(p({ releasedAt: null }))).toEqual({ ready: 0, working: false, missing: 3 });
    expect(cardsDone(p({ cards: { READY: 1, QUEUED: 2 } }))).toEqual({
      ready: 1,
      working: true,
      missing: 0,
    });
    expect(cardsDone(p({ cards: { READY: 2 }, failed: 1 }))).toEqual({
      ready: 2,
      working: false,
      missing: 0,
    });
    // Released, but the jobs not yet made: still working.
    expect(cardsDone(p({ cards: {} }))).toEqual({ ready: 0, working: true, missing: 3 });
    // A seated candidate with no card on the way is counted, not waited for: the page stops asking.
    expect(cardsDone(p({ cards: { READY: 2, SUPERSEDED: 1 } }))).toEqual({
      ready: 2,
      working: false,
      missing: 1,
    });
  });
});

describe('hub and answer key helpers', () => {
  const file = (name: string, size = 10) =>
    new File([new Uint8Array(size)], name, { type: 'image/png' });

  it('names a sheet from its file, and builds the batch from the files picked', () => {
    expect(sheetOf('R00000003.png')).toEqual({ rollNo: 'R00000003', serial: '1' });
    expect(sheetOf('R900000001~2.PNG')).toEqual({ rollNo: 'R900000001', serial: '2' });
    expect(sheetOf('answer-key-S1.txt')).toBeNull();
    expect(sheetOf('../R1.png')).toBeNull();
    const picked = pickSheets(
      [file('R2.png'), file('R1.png'), file('answer-key-S1.txt')],
      'EXAM-2026',
      'S1',
    );
    expect(picked).toMatchObject({ skipped: ['answer-key-S1.txt'], problem: null });
    expect(picked.sheets.map((s) => s.sheetKey)).toEqual([
      'EXAM-2026:S1:R1:1',
      'EXAM-2026:S1:R2:1',
    ]);
    expect(pickSheets([file('R1.png'), file('R1~1.png')], 'E', 'S1').problem).toMatch(/twice/);
    expect(pickSheets([file('R1.png', 0)], 'E', 'S1').problem).toMatch(/empty/);
  });

  it('reads a typed key of 150 answers, with double answers and dropped questions', () => {
    const answers = Array.from({ length: 150 }, (_v, i) => 'ABCD'[i % 4]!);
    answers[1] = 'ca';
    answers[2] = 'x';
    const parsed = parseKey(answers.join(' '));
    expect(parsed.problem).toBeNull();
    expect(parsed.questions?.slice(0, 3)).toEqual([
      { qNo: 1, accepted: ['A'], dropped: false },
      { qNo: 2, accepted: ['A', 'C'], dropped: false },
      { qNo: 3, accepted: [], dropped: true },
    ]);
    expect(parseKey('A B C').problem).toBe('The key has 3 answers; it needs 150');
    expect(parseKey([...answers.slice(0, 149), 'E'].join('\n')).problem).toMatch(/^Question 150/);
    expect(parseKey([...answers.slice(0, 149), 'AA'].join(',')).problem).toMatch(/^Question 150/);
    // As text again (to revise it), and what a revision changes.
    const text = keyText(parsed.questions!);
    expect(text.split('\n')[0]).toBe('A AC X D A');
    expect(parseKey(text).questions).toEqual(parsed.questions);
    const revised = parsed.questions!.map((q) => (q.qNo === 5 ? { ...q, accepted: ['B'] } : q));
    expect(changedQuestions(parsed.questions!, revised)).toEqual([5]);
  });

  it('offers the key statuses the evaluation service accepts next', () => {
    expect(nextKeyStatuses(undefined)).toEqual(['PROVISIONAL', 'FINAL']);
    expect(nextKeyStatuses('PROVISIONAL')).toEqual(['REVISED', 'FINAL']);
    expect(nextKeyStatuses('FINAL')).toEqual([]);
  });
});
