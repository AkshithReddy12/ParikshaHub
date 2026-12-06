import { expect } from 'vitest';

/**
 * Logs in, waiting out the login rate limit (10 a minute per address) when the whole e2e suite has used it up: the
 * suite signs in as several demo roles within a minute.
 */
export async function loginToken(
  base: string,
  username: string,
  password: string,
): Promise<string> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(`${base}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    if (res.status === 429) {
      const wait = Number(res.headers.get('retry-after') ?? '60');
      await new Promise((r) => setTimeout(r, (Math.min(wait, 65) + 1) * 1000));
      continue;
    }
    expect(res.status).toBe(200);
    return ((await res.json()) as { token: string }).token;
  }
  throw new Error(`login as ${username} still rate limited`);
}
