import { randomBytes } from 'node:crypto';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registeredCandidates } from './candidates.js';

/**
 * The candidate's screens through the running stack, in a real browser. A new candidate registers, fills the
 * application with a photo, signature and documents, pays the exam fee at the simulated gateway and comes back to a
 * PAID fee, then changes the photo. A candidate from Scenarios 4 and 5 with a READY card downloads it and checks it.
 * Small sample: one new candidate.
 */
const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:8080';

/** Files with the right magic bytes (the application service sniffs them), different each run. */
const png = (label: string) =>
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from(`${label} ${randomBytes(8).toString('hex')}`),
  ]);
const pdf = (label: string) =>
  Buffer.from(`%PDF-1.4\n% ${label} ${randomBytes(8).toString('hex')}\n%%EOF\n`);

let browser: Browser;

/** A main-menu link by its exact label ("Admit card" is also the start of "Admit card check"). */
const nav = (page: Page, label: string) =>
  page
    .getByRole('navigation', { name: 'Main' })
    .getByRole('link', { name: label, exact: true })
    .click();

const watchErrors = (page: Page, expected: number[] = []) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    // A 404 for an application not yet made is expected, and so are the refusals a test stages; anything else is a
    // fault.
    const status = /status of (\d{3})/.exec(m.text())?.[1];
    if (m.type() === 'error' && ![404, ...expected].includes(Number(status))) errors.push(m.text());
  });
  return errors;
};

describe('web app: candidate screens', () => {
  beforeAll(async () => {
    browser = await chromium.launch();
  });
  afterAll(async () => {
    await browser?.close();
  });

  it('applies with uploads, pays the fee through the gateway, and changes the photo', async () => {
    const page = await browser.newPage();
    // The 403 is the object store's staged refusal, the 423 the staged photo cutoff.
    const errors = watchErrors(page, [403, 423]);
    const username = `webcand${randomBytes(4).toString('hex')}`;
    await page.goto(`${BASE}/register`);
    await page.getByLabel('Username').fill(username);
    await page.getByLabel('Password', { exact: false }).first().fill('web-candidate-pass');
    await page.getByLabel('Password again').fill('web-candidate-pass');
    await page.getByRole('button', { name: 'Create account' }).click();
    await page.getByRole('heading', { name: `Welcome, ${username}` }).waitFor();

    // 1. Apply.
    await nav(page, 'Application');
    await page.getByRole('heading', { name: 'Apply' }).waitFor();
    await page.getByLabel('Full name').fill('Meera Iyer');
    await page.getByLabel('Date of birth').fill('2000-02-29');
    await page.getByLabel("Father's, mother's or guardian's name").fill('Ravi Iyer');
    await page.getByLabel('Mobile number').fill('9876501234');
    await page.getByLabel('Photo ID number').fill('123456789012');
    await page.getByLabel('District preference 1').selectOption('D04');
    await page.getByLabel('District preference 2').selectOption('D05');
    await page.getByLabel('District preference 3').selectOption('D06');
    const file = (name: string, mimeType: string, buffer: Buffer) => ({ name, mimeType, buffer });
    await page.setInputFiles('input[name=photo]', file('photo.png', 'image/png', png('photo')));
    await page.setInputFiles('input[name=signature]', file('sign.png', 'image/png', png('sign')));
    await page.setInputFiles(
      'input[name=doc-MARKS_10TH]',
      file('marks.pdf', 'application/pdf', pdf('marks')),
    );
    await page.setInputFiles(
      'input[name=doc-PHOTO_ID]',
      file('id.pdf', 'application/pdf', pdf('id')),
    );
    // The object store refuses the first file (as an expired or tampered presigned URL would): the page says which
    // file, and submitting again asks for the same slot, gets a fresh URL and carries on.
    let refused = 0;
    await page.route('http://localhost:8333/**', async (route) => {
      if (route.request().method() !== 'PUT' || refused > 0) return route.continue();
      refused += 1;
      await route.fulfill({
        status: 403,
        headers: { 'access-control-allow-origin': '*' },
        body: '',
      });
    });
    await page.getByRole('button', { name: 'Submit application' }).click();
    expect(await page.getByRole('alert').innerText()).toBe('photo.png could not be uploaded');
    expect(refused).toBe(1);
    await page.getByRole('button', { name: 'Submit application' }).click();
    await page.getByRole('heading', { name: 'Your application' }).waitFor({ timeout: 30_000 });
    expect(await page.getByTestId('roll-no').innerText()).toMatch(/^R\d{8}$/);
    expect(await page.getByText('D04, D05, D06').isVisible()).toBe(true);

    // 2. Pay: the fee appears once payment has the submission; the gateway's page sends the browser back.
    await nav(page, 'Fees');
    const pay = page.getByRole('button', { name: /^Pay ₹/ });
    await pay.waitFor({ timeout: 30_000 });
    await pay.click();
    await page.waitForURL(/\/checkout\//);
    await page.getByRole('button', { name: 'Pay' }).click();
    await page.getByRole('link', { name: 'Return to ParikshaHub' }).click();
    await page.waitForURL(/\/me\/fees\?orderId=/);
    await page.getByText(/Payment received/).waitFor({ timeout: 30_000 });
    await page.getByText('Paid', { exact: true }).waitFor({ timeout: 30_000 });

    // 3. Change the photo (no seat yet, so no cutoff and no card to redraw). First the screen shows the server's
    // refusal when the cutoff has passed (the exam's clock decides, not the browser's), then the real change.
    await nav(page, 'Application');
    await page.route(
      '**/api/v1/me/application/photo',
      (route) =>
        route.fulfill({
          status: 423,
          contentType: 'application/json',
          body: JSON.stringify({
            error: {
              code: 'PHOTO_CUTOFF_PASSED',
              message: 'Photo changes closed at 2027-03-14T03:30:00.000Z, before your exam shift',
            },
          }),
        }),
      { times: 1 },
    );
    await page.setInputFiles(
      'input[name=newPhoto]',
      file('late.png', 'image/png', png('late photo')),
    );
    await page.getByRole('button', { name: 'Change photo' }).click();
    expect(await page.getByRole('alert').innerText()).toMatch(/^Photo changes closed at /);
    await page.setInputFiles(
      'input[name=newPhoto]',
      file('new.png', 'image/png', png('new photo')),
    );
    await page.getByRole('button', { name: 'Change photo' }).click();
    await page.getByText(/Photo changed \(version 2\)/).waitFor({ timeout: 30_000 });

    // 4. No seat, so no card; no sheet, so no marks.
    await nav(page, 'Admit card');
    await page.getByText('You do not have an exam seat yet').waitFor();
    await nav(page, 'Marks');
    await page.getByText('No marks yet').waitFor();
    expect(errors).toEqual([]);
    await page.close();
  });

  it('downloads a READY admit card and checks it, as a candidate from Scenarios 4 and 5', async () => {
    // That candidate's session, as the app keeps it, so the suite spends no login on it.
    let token: string | undefined;
    let username = '';
    for (const c of registeredCandidates().reverse()) {
      const res = await fetch(`${BASE}/api/v1/me/admit-card`, {
        headers: { authorization: `Bearer ${c.token}` },
      });
      if (res.ok && ((await res.json()) as { status?: string }).status === 'READY') {
        token = c.token;
        username = c.username;
        break;
      }
    }
    expect(token, 'a READY card from Scenarios 4 and 5').toBeDefined();
    const context = await browser.newContext({ acceptDownloads: true });
    await context.addInitScript(
      (s) => sessionStorage.setItem('ph.session', s),
      JSON.stringify({
        token,
        role: 'CANDIDATE',
        username,
        expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      }),
    );
    const page = await context.newPage();
    const errors = watchErrors(page);
    await page.goto(`${BASE}/me/admit-card`);
    await page.getByText('Your admit card is ready.').waitFor();
    expect(await page.getByTestId('card-centre').innerText()).toMatch(/\S/);
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Download admit card (PDF)' }).click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/^admit-card-v\d+\.pdf$/);
    const path = await download.path();
    const { readFile } = await import('node:fs/promises');
    expect((await readFile(path)).subarray(0, 5).toString()).toBe('%PDF-');

    await page.getByRole('link', { name: /Check this card/ }).click();
    expect(await page.getByTestId('qr-result').innerText()).toMatch(
      /Valid: this is the current admit card/,
    );
    expect(errors).toEqual([]);
    await context.close();
  });
});
