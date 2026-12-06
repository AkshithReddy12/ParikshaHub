/** The QR code on an admit card holds `PHCARD1:{token}`; the token is 43 base64url characters. */
const TOKEN = /^(?:PHCARD1:)?([A-Za-z0-9_-]{43})$/;

/** The token in what was pasted or scanned (spaces trimmed), or null when it cannot be one. */
export function tokenFrom(text: string): string | null {
  return TOKEN.exec(text.trim())?.[1] ?? null;
}

/** The public check's answer (openapi.yaml `QrCheck`): FR-CARD-010 fields only. */
export interface QrCheckResult {
  readonly valid: boolean;
  readonly status: 'VALID' | 'SUPERSEDED' | 'WITHDRAWN' | 'UNKNOWN';
  readonly cardVersion?: number;
  readonly maskedName?: string;
  readonly centre?: string;
  readonly shift?: string;
}

export const STATUS_TEXT: Record<QrCheckResult['status'], string> = {
  VALID: 'Valid: this is the current admit card.',
  SUPERSEDED: 'Not valid: a newer admit card replaced this one.',
  WITHDRAWN: 'Not valid: this admit card was withdrawn.',
  UNKNOWN: 'Not valid: no admit card has this code.',
};
