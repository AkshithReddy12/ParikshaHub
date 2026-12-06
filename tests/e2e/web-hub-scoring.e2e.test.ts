import { randomInt, randomUUID } from 'node:crypto';
import { sampleFiles } from '@ph/sim-hub';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loginToken } from './login.js';

/**
 * The scanning hub's, the controller's and the board administrator's result screens through the running stack, in a
 * real browser. A hub sends a sample batch of 6 sheets (one cut short by the scanner) and the connection drops after
 * two; sending again sends only the rest. The cut sheet is set aside and the controller acknowledges its alert. The
 * controller publishes shift S1's key from the sample key file, looks up a roll number's marks, revises one answer and
 * sees the explanation of the change. Small sample: 6 sheets, new roll numbers and batch id each run.
 */
const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:8080';
const PASSWORD = process.env.DEMO_PASSWORD ?? 'parikshahub-demo';
const SHEETS = 6;

let browser: Browser;

async function signedIn(role: 'HUB' | 'CONTROLLER' | 'BOARD_ADMIN'): Promise<BrowserContext> {
  const username = `demo.${role.toLowerCase()}`;
  const token = await loginToken(BASE, username, PASSWORD);
  const context = await browser.newContext();
  await context.addInitScript(
    (s) => sessionStorage.setItem('ph.session', s),
    JSON.stringify({
      token,
      role,
      username,
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    }),
  );
  return context;
}

/** Page errors, and console errors other than the ones a step stages (a dropped upload, a sheet not yet scored). */
const watchErrors = (page: Page, expected: RegExp[] = []) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error' && !expected.some((re) => re.test(m.text()))) errors.push(m.text());
  });
  return errors;
};

const nav = (page: Page, label: string) =>
  page
    .getByRole('navigation', { name: 'Main' })
    .getByRole('link', { name: label, exact: true })
    .click();

describe('web app: hub upload, alerts, answer keys and marks', () => {
  beforeAll(async () => {
    browser = await chromium.launch();
  });
  afterAll(async () => {
    await browser?.close();
  });

  const batchId = `WEB-${randomUUID().slice(0, 8)}`;
  const files = sampleFiles({
    examId: 'EXAM-2026',
    shiftId: 'S1',
    count: SHEETS,
    rolls: [],
    firstRoll: randomInt(100_000_000, 900_000_000),
    seed: randomInt(1, 1_000_000),
    corrupt: [3],
  });
  const sheets = files.filter((f) => f.name.endsWith('.png'));
  const cut = sheets[3]!.name.replace('.png', '');
  const roll = sheets[0]!.name.replace('.png', '');

  it('sends a batch, resumes it after a dropped connection, and shows the sheet set aside', async () => {
    const context = await signedIn('HUB');
    const page = await context.newPage();
    const errors = watchErrors(page, [/ERR_FAILED|Failed to fetch/]);
    await page.goto(`${BASE}/hub/sessions`);
    await page.getByRole('heading', { name: 'Upload a batch' }).waitFor();
    await page.getByLabel('Batch id').fill(batchId);
    // The whole sample folder, answer key included: the key is left out of the batch.
    await page.setInputFiles(
      'input[name=sheets]',
      files.map((f) => ({
        name: f.name,
        mimeType: f.name.endsWith('.png') ? 'image/png' : 'text/plain',
        buffer: f.bytes,
      })),
    );
    expect(await page.getByTestId('picked').innerText()).toBe(
      `${SHEETS} sheets for EXAM-2026 shift S1 (1 other files left out).`,
    );
    // The connection drops on the third sheet.
    let puts = 0;
    await page.route('**/api/v1/hub/sessions/*/sheets/*', (route) => {
      puts += 1;
      return puts === 3 ? route.abort('failed') : route.continue();
    });
    await page.getByRole('button', { name: 'Send the batch' }).click();
    expect(await page.getByRole('alert').innerText()).toMatch(/Cannot reach the server/);
    await page.getByRole('button', { name: 'Send the batch' }).click();
    await page
      .getByText(`Sent ${SHEETS - 2} of ${SHEETS - 2} sheets.`)
      .waitFor({ timeout: 30_000 });
    const progress = page.getByTestId('batch-progress');
    await expect
      .poll(() => progress.innerText(), { timeout: 60_000 })
      .toBe(`${SHEETS - 1} of ${SHEETS} sheets accepted, 1 set aside.`);
    const problem = page.getByTestId('batch').locator('tbody tr');
    expect(await problem.innerText()).toMatch(new RegExp(`EXAM-2026:S1:${cut}:1\\s+Set aside`));
    expect(errors).toEqual([]);
    await context.close();
  });

  it('acknowledges the alert, publishes and revises a key, and explains a roll number’s marks', async () => {
    const context = await signedIn('CONTROLLER');
    const page = await context.newPage();
    // A lookup before the sheet is scored is a 404 from the service, shown on the page.
    const errors = watchErrors(page, [/status of 404/]);

    // 1. The alert names the hub, the batch and the sheet.
    await page.goto(`${BASE}/admin/alerts`);
    const alert = page.getByTestId(`alert-${batchId}`);
    await alert.waitFor({ timeout: 30_000 });
    expect(await alert.innerText()).toMatch(new RegExp(`EXAM-2026:S1:${cut}:1\\s+UNDECODABLE`));
    await alert.getByRole('button', { name: 'Acknowledge' }).click();
    await alert.getByText(/Acknowledged /).waitFor();

    // 2. Shift S1's key from the sample key file (the next status this shift takes: provisional, or a revision).
    await nav(page, 'Answer keys and scoring');
    await page.getByRole('heading', { name: 'Publish a key' }).waitFor();
    await page.getByLabel('Shift').selectOption('S1');
    await page.getByLabel('Reason').first().fill('Key from the sample file');
    const key = files.find((f) => f.name === 'answer-key-S1.txt')!;
    await page.setInputFiles('input[name=keyFile]', {
      name: key.name,
      mimeType: 'text/plain',
      buffer: key.bytes,
    });
    await page.getByTestId('key-check').waitFor();
    await page.getByRole('button', { name: 'Publish the key for S1' }).click();
    await page.getByRole('button', { name: 'Yes, publish' }).click();
    const published = await page.getByTestId('published').innerText();
    const version = Number(/Published version (\d+)/.exec(published)?.[1]);
    expect(version).toBeGreaterThan(0);

    // 3. The roll number's marks against that key, once scored.
    const marksFor = async (expected: RegExp) => {
      await expect
        .poll(
          async () => {
            await page.goto(`${BASE}/admin/marks?rollNo=${roll}`);
            await page
              .getByTestId('marks')
              .or(page.getByTestId('no-marks'))
              .or(page.getByRole('alert'))
              .waitFor();
            return (await page.getByTestId('marks').count())
              ? page.getByTestId('marks').innerText()
              : '';
          },
          { timeout: 60_000, interval: 1_000 },
        )
        .toMatch(expected);
      return page.getByTestId('marks').innerText();
    };
    expect(await marksFor(new RegExp(`\\b${version} \\(`))).toMatch(`roll ${roll}`);

    // 4. Revise one answer: Q5 moves to another option. Only that question differs; the marks explain it.
    await nav(page, 'Answer keys and scoring');
    await page.getByRole('heading', { name: 'Publish a key' }).waitFor();
    await page.getByLabel('Shift').selectOption('S1');
    await page.getByRole('button', { name: `Start from version ${version}` }).click();
    const answers = (await page.getByLabel('Answers').inputValue()).split(/\s+/);
    answers[4] = answers[4] === 'A' ? 'B' : 'A';
    await page.getByLabel('Answers').fill(answers.join(' '));
    expect(await page.getByTestId('key-check').innerText()).toBe(
      `1 questions differ from version ${version}: 5.`,
    );
    await page.getByLabel('Status').selectOption('REVISED');
    await page.getByLabel('Reason').first().fill('Q5 corrected');
    await page.getByRole('button', { name: 'Publish the key for S1' }).click();
    await page.getByRole('button', { name: 'Yes, publish' }).click();
    expect(await page.getByTestId('published').innerText()).toBe(
      `Published version ${version + 1} for shift S1: 1 questions changed, the shift is being re-scored.`,
    );
    const explained = await marksFor(new RegExp(`Key ${version} → ${version + 1}`));
    expect(explained).toMatch(/Q5 corrected/);
    expect(errors).toEqual([]);
    await context.close();
  });

  it('shows the board administrator the scoring and alerts without the controls', async () => {
    const context = await signedIn('BOARD_ADMIN');
    const page = await context.newPage();
    const errors = watchErrors(page);
    await page.goto(`${BASE}/admin/scoring`);
    await page.getByTestId('shifts').waitFor();
    expect(await page.getByRole('heading', { name: 'Publish a key' }).count()).toBe(0);
    await page.goto(`${BASE}/admin/alerts`);
    await page.getByRole('button', { name: 'All' }).click();
    await page.getByTestId(`alert-${batchId}`).waitFor();
    expect(errors).toEqual([]);
    await context.close();
  });
});
