import { randomBytes } from 'node:crypto';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registeredCandidates } from './candidates.js';

/**
 * The demo web app through the running stack, in a real browser: the gateway serves it on the API's origin. A demo
 * user signs in and sees their role's menu, a new candidate registers, deep links survive a reload, and the public
 * QR check answers for a real admit card (from Scenarios 4 and 5) and for a made-up code.
 */
const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:8080';
const PASSWORD = process.env.DEMO_PASSWORD ?? 'parikshahub-demo';

let browser: Browser;

/** Submits the sign-in form, waiting out the login rate limit once (the suite signs in a lot within a minute). */
async function signIn(page: Page, username: string, password: string) {
  for (let attempt = 0; attempt < 2; attempt++) {
    await page.getByLabel('Username').fill(username);
    await page.getByLabel('Password').fill(password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    const outcome = await Promise.race([
      page
        .waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 10_000 })
        .then(() => 'in'),
      page
        .getByRole('alert')
        .waitFor({ timeout: 10_000 })
        .then(() => 'alert'),
    ]);
    if (outcome === 'in') return;
    const text = await page.getByRole('alert').innerText();
    if (!/Too many attempts/.test(text)) throw new Error(`sign-in failed: ${text}`);
    await page.waitForTimeout(61_000);
  }
  throw new Error('still rate limited');
}

describe('web app: shell, sign-in and the public QR check', () => {
  beforeAll(async () => {
    browser = await chromium.launch();
  });
  afterAll(async () => {
    await browser?.close();
  });

  it('signs a demo controller in, shows their menu, keeps a deep link, and signs out', async () => {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text());
    });
    await page.goto(`${BASE}/`);
    await expect.poll(() => new URL(page.url()).pathname).toBe('/login');
    await signIn(page, 'demo.controller', PASSWORD);
    await page.getByRole('heading', { name: 'Welcome, demo.controller' }).waitFor();
    expect(await page.getByText('Exam controller').first().isVisible()).toBe(true);
    const menu = page.getByRole('navigation', { name: 'Main' });
    for (const label of ['Allocation runs', 'Admit cards', 'Alerts', 'Admit card check']) {
      expect(await menu.getByText(label).isVisible(), label).toBe(true);
    }
    // A reload of a deep link is served the app, and the session survives it.
    await page.goto(`${BASE}/check`);
    await page.reload();
    await page.getByRole('heading', { name: 'Admit card check' }).waitFor();
    expect(await page.getByText('demo.controller').isVisible()).toBe(true);
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect.poll(() => new URL(page.url()).pathname).toBe('/login');
    expect(errors).toEqual([]);
    await page.close();
  });

  it('registers a new candidate, who lands on the candidate home', async () => {
    const page = await browser.newPage();
    const username = `web${randomBytes(4).toString('hex')}`;
    await page.goto(`${BASE}/register`);
    await page.getByLabel('Username').fill(username);
    await page.getByLabel('Password', { exact: false }).first().fill('web-candidate-pass');
    await page.getByLabel('Password again').fill('web-candidate-pass');
    await page.getByRole('button', { name: 'Create account' }).click();
    await page.getByRole('heading', { name: `Welcome, ${username}` }).waitFor();
    expect(await page.getByText('Candidate', { exact: true }).first().isVisible()).toBe(true);
    // The same name again is refused, with the API's message.
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.goto(`${BASE}/register`);
    await page.getByLabel('Username').fill(username);
    await page.getByLabel('Password', { exact: false }).first().fill('web-candidate-pass');
    await page.getByLabel('Password again').fill('web-candidate-pass');
    await page.getByRole('button', { name: 'Create account' }).click();
    expect(await page.getByRole('alert').innerText()).toMatch(/taken/);
    await page.close();
  });

  it('checks a real admit card and a made-up code, without signing in', async () => {
    // A READY card from Scenarios 4 and 5, read through the API with that candidate's session.
    let qrToken: string | undefined;
    for (const c of registeredCandidates().reverse()) {
      const res = await fetch(`${BASE}/api/v1/me/admit-card`, {
        headers: { authorization: `Bearer ${c.token}` },
      });
      if (!res.ok) continue;
      const card = (await res.json()) as { status?: string; qrToken?: string };
      if (card.status === 'READY' && card.qrToken) {
        qrToken = card.qrToken;
        break;
      }
    }
    expect(qrToken, 'a READY card from Scenarios 4 and 5').toBeDefined();

    const page = await browser.newPage();
    await page.goto(`${BASE}/check`);
    await page.getByLabel('QR code text').fill(`PHCARD1:${qrToken}`);
    await page.getByRole('button', { name: 'Check' }).click();
    const result = page.getByTestId('qr-result');
    await result.waitFor();
    expect(await result.innerText()).toMatch(/Valid: this is the current admit card/);
    expect(new URL(page.url()).pathname).toBe(`/check/${qrToken}`);

    await page.goto(`${BASE}/check/${'x'.repeat(43)}`);
    await result.waitFor();
    expect(await result.innerText()).toMatch(/no admit card has this code/);
    await page.getByLabel('QR code text').fill('not a code');
    await page.getByRole('button', { name: 'Check' }).click();
    expect(await page.getByRole('alert').first().innerText()).toMatch(/not an admit card code/);
    await page.close();
  });
});
