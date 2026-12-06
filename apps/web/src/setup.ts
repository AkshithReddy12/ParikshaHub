/**
 * Checks and conversions for the exam-setup screens. They mirror the catalog's own rules (services/catalog/src/app.ts)
 * so the form can say what is wrong before sending; the catalog checks everything again.
 */

/** Seats per centre-shift, general plus ground floor (FR-CENT-002). */
export const MIN_SEATS = 200;
export const MAX_SEATS = 1_200;

const CODE = /^[A-Z0-9][A-Z0-9_-]{0,31}$/;

export const isCode = (s: string): boolean => CODE.test(s);

export interface Capacity {
  generalSeats: number;
  groundFloorSeats: number;
  scribeSlots: number;
}

/** What is wrong with one shift's seats, or null. */
export function capacityProblem(c: Capacity): string | null {
  const values = [c.generalSeats, c.groundFloorSeats, c.scribeSlots];
  if (values.some((v) => !Number.isInteger(v) || v < 0))
    return 'Seats must be whole numbers, 0 or more.';
  if (c.scribeSlots > c.groundFloorSeats) return 'Scribe slots cannot exceed ground-floor seats.';
  const seats = c.generalSeats + c.groundFloorSeats;
  if (seats < MIN_SEATS || seats > MAX_SEATS) {
    return `General plus ground-floor seats must be ${MIN_SEATS} to ${MAX_SEATS} (now ${seats}).`;
  }
  return null;
}

/** "d02, D03 d04" → ["D02", "D03", "D04"]: codes separated by commas or spaces, upper-cased. */
export const parseCodes = (text: string): string[] =>
  text
    .split(/[\s,]+/)
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);

/** What is wrong with one district's nearby list, or null. */
export function nearbyProblem(
  from: string,
  nearby: readonly string[],
  known: readonly string[],
): string | null {
  const unknown = nearby.filter((d) => !known.includes(d));
  if (unknown.length) return `Unknown district ${unknown.join(', ')}.`;
  if (nearby.includes(from)) return `${from} cannot be near itself.`;
  if (new Set(nearby).size !== nearby.length) return 'A district is listed twice.';
  if (nearby.length > 50) return 'At most 50 nearby districts.';
  return null;
}

/** An ISO time as a `datetime-local` input value, in the browser's time zone. */
export function toLocalInput(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** A `datetime-local` input value (browser time zone) as an ISO time, or null when empty or invalid. */
export function fromLocalInput(value: string): string | null {
  if (!value) return null;
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

/** What is wrong with a shift's times, or null: reporting, then gate closing, then the start (at or after it). */
export function shiftTimesProblem(t: {
  reportingAt: string;
  gateClosesAt: string;
  startsAt: string;
}): string | null {
  const [r, g, s] = [t.reportingAt, t.gateClosesAt, t.startsAt].map((x) => Date.parse(x));
  if ([r, g, s].some((x) => Number.isNaN(x))) return 'Give all three times.';
  if (!(r! < g!)) return 'Reporting must be before the gate closes.';
  if (!(g! <= s!)) return 'The gate must close at or before the start.';
  return null;
}

/**
 * The body of a centre cancellation: always the shifts the person ticked, never "every shift". The catalog reads a
 * missing list as all of the centre's shifts at the time the request arrives, which may include one added after the
 * page loaded that nobody confirmed. Cancelling is final.
 */
export function cancelBody(picked: readonly string[], reason: string, effectiveAt: string | null) {
  return {
    shiftIds: [...picked].sort(),
    reason: reason.trim(),
    ...(effectiveAt ? { effectiveAt } : {}),
  };
}

/** "S1 and S3", "S1, S2 and S3". */
export function listed(items: readonly string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1)!}`;
}

/** The browser's time zone, to label `datetime-local` inputs. */
export const browserTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;
