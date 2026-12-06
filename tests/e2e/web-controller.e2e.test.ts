import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loginToken } from './login.js';

/**
 * The exam controller's screens through the running stack, in a real browser, after the scenarios, Scenario 3
 * included (vitest.config.ts LATER): the base run is finalised, cards are released, and a cancelled centre's
 * candidates were relocated. Runs and their summary, a resolution run started and discarded, a verification of the
 * base run, card-release progress, and a relocated candidate with their notification. A board administrator reads
 * the same pages without the controls. Small sample: the candidates those scenarios registered.
 */
const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:8080';
const PASSWORD = process.env.DEMO_PASSWORD ?? 'parikshahub-demo';

let browser: Browser;

/** A context signed in as a demo role, the way the app keeps its session (the suite spends its logins fast). */
async function signedIn(
  role: 'CONTROLLER' | 'BOARD_ADMIN',
): Promise<{ context: BrowserContext; token: string }> {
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
  return { context, token };
}

const watchErrors = (page: Page) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  return errors;
};

/** The newest run row of a kind, once it shows a status. */
const newestRow = (page: Page, kind: string, status: string) =>
  page.locator('tbody tr', { hasText: kind }).filter({ hasText: status }).first();

describe('web app: exam controller screens', () => {
  beforeAll(async () => {
    browser = await chromium.launch();
  });
  afterAll(async () => {
    await browser?.close();
  });

  it('reads runs, discards a resolution run, verifies the base run, and looks up notifications', async () => {
    const { context } = await signedIn('CONTROLLER');
    const page = await context.newPage();
    const errors = watchErrors(page);

    // 1. The runs: the base run is finalised; its page shows the summary and no approval.
    await page.goto(`${BASE}/admin/allocation`);
    await page.getByRole('heading', { name: 'Allocation runs' }).waitFor();
    const base = page.locator('tbody tr', { hasText: 'Base run' }).filter({ hasText: 'Finalised' });
    await base.first().waitFor();
    // Scenario 2 also verified it: the base run is the oldest "Base run" row.
    const baseRow = base.last();
    await baseRow.getByRole('link').click();
    await page.getByText('Every seat has been published').waitFor();
    expect(await page.getByTestId('run-summary').innerText()).toMatch(/Seated\s+\d+/);
    expect(await page.getByRole('button', { name: /Approve run/ }).count()).toBe(0);
    await page.getByRole('link', { name: '← All runs' }).click();

    // 2. A resolution run (nothing to resolve in this sample): computed, then discarded on its page. It is discarded,
    // not approved, on purpose: approving publishes seats the board administrator's test and any rerun depend on, and
    // Scenarios 2 and 3 already approve runs through the same API. The approve step's wording is checked here.
    await page.getByRole('button', { name: 'Seat the exceptions' }).click();
    const resolution = newestRow(page, 'Exception resolution', 'Computed');
    await resolution.waitFor({ timeout: 30_000 });
    await resolution.getByRole('link').click();
    await page.getByText('Computed and waiting for approval').waitFor();
    await page.getByRole('heading', { name: 'Who moves' }).waitFor();
    await page.getByRole('button', { name: /^Approve run \d+$/ }).click();
    expect(
      await page.getByText(/^Approving publishes \d+ seats .* It cannot be undone\.$/).isVisible(),
    ).toBe(true);
    await page.getByRole('button', { name: 'Back' }).click();
    await page.getByRole('button', { name: /^Discard run \d+$/ }).click();
    expect(await page.getByText('Discarding rolls the run back').isVisible()).toBe(true);
    await page.getByRole('button', { name: 'Yes, discard it' }).click();
    await page.getByText('Discarded and rolled back').waitFor();
    await page.getByRole('link', { name: '← All runs' }).click();
    // With the resolution run gone, another may be started again.
    await page.getByRole('button', { name: 'Seat the exceptions' }).waitFor();

    // 3. A verification of the base run: recomputed from its frozen input, the same seats.
    await page.getByRole('button', { name: 'Verify the base run' }).click();
    const verification = newestRow(page, 'Verification', 'Computed');
    await verification.waitFor({ timeout: 30_000 });
    await verification.getByRole('link').click();
    await page.getByText('The recomputation matches the finalised run').waitFor();

    // 4. Card release progress: released, every seated candidate has a card (the release is not pressed again).
    await page
      .getByRole('navigation', { name: 'Main' })
      .getByRole('link', { name: 'Admit cards', exact: true })
      .click();
    const progress = await page.getByTestId('cards-progress').innerText();
    const [, ready, seated] = /(\d+) of (\d+) seated candidates have a card/.exec(progress) ?? [];
    expect(Number(seated)).toBeGreaterThan(0);
    expect(ready).toBe(seated);
    await page.getByRole('button', { name: 'Release again' }).click();
    expect(
      await page.getByRole('button', { name: `Yes, release for ${seated} candidates` }).isVisible(),
    ).toBe(true);
    await page.getByRole('button', { name: 'Back' }).click();

    // 5. Scenario 3's relocation run: who it moved, and that candidate's notification (a seat change is told; a base
    // run seat is told with the card instead). A made-up candidate id is refused first.
    await page
      .getByRole('navigation', { name: 'Main' })
      .getByRole('link', { name: 'Notifications', exact: true })
      .click();
    await page.getByLabel('Candidate id').fill('not-an-id');
    await page.getByRole('button', { name: 'Look up' }).click();
    expect(await page.getByRole('alert').innerText()).toMatch(/36 characters/);
    await page
      .getByRole('navigation', { name: 'Main' })
      .getByRole('link', { name: 'Allocation runs', exact: true })
      .click();
    const relocation = page
      .locator('tbody tr', { hasText: 'Relocation' })
      .filter({ hasText: 'Finalised' })
      // One that moved someone: its progress reads "1 of 1 (100%)"; a run with no one to move shows a dash.
      .filter({ hasText: / of \d/ })
      .first();
    await relocation.getByRole('link').click();
    const moved = page.getByTestId('run-changes').locator('tbody tr').first();
    await moved.waitFor();
    expect(await moved.innerText()).toMatch(/\S+\s+\S+ \(\w[\w ]*\)\s+\S+ \(\w[\w ]*\)/);
    await moved.getByRole('link').click();
    const table = page.getByTestId('notifications');
    await table.waitFor();
    expect(await table.innerText()).toMatch(/Seat changed/);
    expect(page.url()).toMatch(/candidateId=[0-9a-f-]{36}/);
    expect(errors).toEqual([]);
    await context.close();
  });

  it('shows the board administrator the same runs without the controls', async () => {
    const { context } = await signedIn('BOARD_ADMIN');
    const page = await context.newPage();
    const errors = watchErrors(page);
    await page.goto(`${BASE}/admin/allocation`);
    await page.getByRole('heading', { name: 'Allocation runs' }).waitFor();
    await page.locator('tbody tr', { hasText: 'Base run' }).first().waitFor();
    expect(await page.getByRole('heading', { name: 'Start a run' }).count()).toBe(0);
    await page.goto(`${BASE}/admin/admit-cards`);
    await page.getByTestId('cards-progress').waitFor();
    expect(await page.getByRole('button', { name: /Release/ }).count()).toBe(0);
    expect(errors).toEqual([]);
    await context.close();
  });
});
