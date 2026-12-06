/** Calls the gateway (`/api/v1`) on this origin. Errors come back as `{ error: { code, message } }`. */

export const API = '/api/v1';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface ApiOptions {
  readonly method?: string;
  readonly body?: unknown;
  readonly token?: string | null;
  readonly headers?: Record<string, string>;
  /** Raw bytes to send instead of a JSON body (a scanned sheet), with their content type. */
  readonly bytes?: { readonly data: ArrayBuffer; readonly contentType: string };
}

/** The error a failed response carries, or a generic one when it is not the API's JSON. */
export function toApiError(status: number, body: unknown): ApiError {
  const error = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  const code = typeof error?.code === 'string' ? error.code : `HTTP_${status}`;
  const message =
    typeof error?.message === 'string' ? error.message : `The request failed (${status})`;
  return new ApiError(status, code, message);
}

/** Called once a request comes back 401 with a token: the session has ended. */
let onSessionEnded: (() => void) | undefined;
export const setSessionEndedHandler = (handler: (() => void) | undefined): void => {
  onSessionEnded = handler;
};

export async function api<T>(path: string, options: ApiOptions = {}): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json', ...options.headers };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  let body: BodyInit | undefined;
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body);
  } else if (options.bytes) {
    headers['content-type'] = options.bytes.contentType;
    body = options.bytes.data;
  }
  const res = await fetch(`${API}${path}`, {
    method: options.method ?? (body ? 'POST' : 'GET'),
    headers,
    ...(body ? { body } : {}),
  });
  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!res.ok) {
    if (res.status === 401 && options.token) onSessionEnded?.();
    throw toApiError(res.status, parsed);
  }
  return parsed as T;
}

/** A message for the person, from any error a call can throw. */
export function describeError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 429) return 'Too many attempts. Wait a minute and try again.';
    return err.message;
  }
  if (err instanceof TypeError) return 'Cannot reach the server. Check that the stack is running.';
  return 'Something went wrong.';
}
