import { randomBytes } from 'node:crypto';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loginToken } from './login.js';

/**
 * The board administrator's screens through the running stack, in a real browser: add a centre with its seats, change
 * a shift's seats, publish the nearby-districts policy again, then cancel one of the new centre's shifts. It runs
 * after every other scenario (vitest.config.ts LATER) and touches only a centre it creates, in the last district, so
 * nothing else sees its changes. Small sample: one centre, three shifts.
 */
const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:8080';
const PASSWORD = process.env.DEMO_PASSWORD ?? 'parikshahub-demo';
const DISTRICT = 'D30';

let browser: Browser;

/** A main-menu link by its exact label. */
const nav = (page: Page, label: string) =>
  page
    .getByRole('navigation', { name: 'Main' })
    .getByRole('link', { name: label, exact: true })
    .click();

describe('web app: board administrator screens', () => {
  beforeAll(async () => {
    browser = await chromium.launch();
  });
  afterAll(async () => {
    await browser?.close();
  });

  it('adds a centre, changes its seats, publishes nearby districts, and cancels a shift', async () => {
    // The administrator's session as the app keeps it: the suite has spent most of its logins by now.
    const token = await loginToken(BASE, 'demo.board_admin', PASSWORD);
    const context = await browser.newContext();
    await context.addInitScript(
      (s) => sessionStorage.setItem('ph.session', s),
      JSON.stringify({
        token,
        role: 'BOARD_ADMIN',
        username: 'demo.board_admin',
        expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      }),
    );
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text());
    });
    const code = `CW${randomBytes(2).toString('hex').toUpperCase()}`;

    // 1. Add a centre in the last district: three shifts at 400 general, 100 ground floor, 10 scribes.
    await page.goto(`${BASE}/admin/catalog`);
    await page.getByRole('heading', { name: 'Exam setup' }).waitFor();
    await page.locator('select[name=district]').selectOption(DISTRICT);
    await page.getByRole('button', { name: 'Add a centre' }).click();
    await page.getByLabel('Centre code').fill(code);
    await page.getByLabel('Name', { exact: true }).fill('Browser test college');
    await page.getByLabel('Address').fill('1 Test Road, District 30');
    await page.getByRole('button', { name: 'Save centre' }).click();
    const s1 = page.getByTestId(`seats-${code}-S1`);
    await s1.waitFor();
    expect(await s1.innerText()).toMatch(/S1\s+400\s+100\s+10\s+Active/);

    // 2. Edit it: too few seats is refused in the form; then S2's general seats become 500.
    await page.getByRole('button', { name: `Edit ${code}` }).click();
    await page.getByLabel('S1 general seats').fill('50');
    await page.getByRole('button', { name: 'Save centre' }).click();
    expect(await page.getByRole('alert').innerText()).toBe(
      'S1: General plus ground-floor seats must be 200 to 1200 (now 150).',
    );
    await page.getByLabel('S1 general seats').fill('400');
    await page.getByLabel('S2 general seats').fill('500');
    await page.getByRole('button', { name: 'Save centre' }).click();
    await page.getByRole('heading', { name: `Edit ${code}` }).waitFor({ state: 'detached' });
    expect(await page.getByTestId(`seats-${code}-S2`).innerText()).toMatch(/S2\s+500\s+100\s+10/);

    // 3. Nearby districts: a district near itself is refused; the same list again publishes a new version.
    await page.locator('select[name=nearbyFrom]').selectOption(DISTRICT);
    const nearby = page.getByLabel('Nearby districts, in order');
    const list = await nearby.inputValue();
    expect(list).toMatch(/^D\d\d/);
    await nearby.fill(`${list}, ${DISTRICT}`);
    await page.getByRole('button', { name: 'Publish a new version' }).click();
    expect(await page.getByRole('alert').innerText()).toBe(`${DISTRICT} cannot be near itself.`);
    await nearby.fill(list);
    await page.getByRole('button', { name: 'Publish a new version' }).click();
    expect(await page.getByRole('status').innerText()).toMatch(/^Published version \d+\./);

    // The shifts are listed (editing them would re-time every centre's cards, so this test leaves them).
    for (const shift of ['S1', 'S2', 'S3']) {
      expect(await page.getByRole('button', { name: `Edit shift ${shift}` }).isVisible()).toBe(
        true,
      );
    }

    // 4. Cancel S1 of the new centre: only once the reason is given and the warning ticked. The button says exactly
    // what will happen, and the request names the ticked shifts.
    await nav(page, 'Cancel a centre');
    await page.getByRole('heading', { name: 'Cancel a centre' }).waitFor();
    await page.locator('select[name=district]').selectOption(DISTRICT);
    await page.locator('select[name=centre]').selectOption(code);
    await page.getByRole('checkbox', { name: /^S1 / }).check();
    const cancelS1 = page.getByRole('button', {
      name: `Cancel S1 at ${code} · Browser test college`,
    });
    await page.getByLabel('Reason').fill('Browser test: building closed');
    expect(await cancelS1.isDisabled()).toBe(true);
    const sure = page.getByLabel('I understand that cancelling cannot be undone');
    await sure.check();
    const cancelRequest = (): Promise<unknown> =>
      page
        .waitForRequest(
          (r) => r.method() === 'POST' && r.url().endsWith(`/admin/centres/${code}/cancel`),
        )
        .then((r) => r.postDataJSON() as unknown);
    let sent = cancelRequest();
    await cancelS1.click();
    expect(await sent).toMatchObject({ shiftIds: ['S1'], reason: 'Browser test: building closed' });
    expect(await page.getByRole('status').innerText()).toMatch(
      new RegExp(`^Cancelled ${code}:S1\\.`),
    );
    // S1 is now shown as cancelled and cannot be picked again.
    await page.getByText('Cancelled', { exact: true }).waitFor();
    expect(await page.getByRole('checkbox', { name: /^S1 / }).count()).toBe(0);

    // 5. Every remaining shift ticked: the request still lists them, never "every shift" (which the catalog would read
    // as all of the centre's shifts when it arrives, including one added since the page loaded).
    await page.getByRole('checkbox', { name: /^S2 / }).check();
    await page.getByRole('checkbox', { name: /^S3 / }).check();
    await sure.check();
    sent = cancelRequest();
    await page
      .getByRole('button', { name: `Cancel S2 and S3 at ${code} · Browser test college` })
      .click();
    expect(await sent).toMatchObject({ shiftIds: ['S2', 'S3'] });
    // The result replaces the first one once this cancel is done.
    await page.getByText(`Cancelled ${code}:S2, ${code}:S3.`).waitFor();
    // A new centre has no seated candidates, so no one is moved; relocation itself is Scenario 3's test.

    // Exam setup shows it too.
    await nav(page, 'Exam setup');
    await page.getByRole('heading', { name: 'Exam setup' }).waitFor();
    await page.locator('select[name=district]').selectOption(DISTRICT);
    for (const shift of ['S1', 'S2', 'S3']) {
      expect(await page.getByTestId(`seats-${code}-${shift}`).innerText()).toMatch(/Cancelled/);
    }
    expect(errors).toEqual([]);
    await context.close();
  });
});
