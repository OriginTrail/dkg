import { test, expect } from '../fixtures/base.js';
import { EXPECTED_MIN_PEERS } from '../helpers/real-node.js';

// `/network` forwards to the Network tab in Observability. The Vite dev
// server is configured with `base: '/ui/'`, so absolute paths like
// `/network` get rewritten by the dev server to "did you mean
// /ui/network?". We use a path relative to the configured `baseURL`
// (`http://localhost:<port>/ui/`) instead.
//
// Stat-card labels are sentence case ("Total connections"); the label
// assertion below lowercases them first.

test.describe('Network tab in Observability (/ui/network)', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('network', { waitUntil: 'domcontentloaded' });
    await page
      .getByRole('heading', { name: 'Observability', level: 1 })
      .waitFor({ state: 'visible', timeout: 15_000 });
  });

  test('opens the Network tab in Observability', async ({ page }) => {
    const heading = page.getByRole('heading', { name: 'Observability', level: 1 });
    await expect(heading).toBeVisible();
    await expect(heading).toHaveClass(/page-title/);
  });

  test('renders exactly four stat cards', async ({ page }) => {
    const cards = page.locator('.stats-grid .stat-card');
    await expect(cards.first()).toBeVisible();
    await expect(cards).toHaveCount(4);
  });

  test('stat cards expose the documented labels', async ({ page }) => {
    const labels = page.locator('.stats-grid .stat-label');
    const texts = (await labels.allInnerTexts()).map((t) => t.trim().toLowerCase());
    expect(texts).toEqual([
      'total connections',
      'direct',
      'relayed',
      'known agents',
    ]);
  });

  // global-setup waits until this node has EXPECTED_MIN_PEERS peers, so from here on an empty
  // number, list or table is a fault of the page or the route. The page reads again every 10 s.
  test('stat values are numbers and count the connected peers', async ({ page }) => {
    const values = page.locator('.stats-grid .stat-value');
    await expect(values).toHaveCount(4);
    await expect.poll(async () => Number((await values.first().innerText()).trim()), {
      message: 'total connections', timeout: 25_000,
    }).toBeGreaterThanOrEqual(EXPECTED_MIN_PEERS);
    for (const raw of await values.allInnerTexts()) expect(raw.trim()).toMatch(/^\d+$/);
  });

  test('Active connections lists the connected peers', async ({ page }) => {
    const rows = page
      .locator('.card')
      .filter({ has: page.locator('.card-title', { hasText: 'Active connections' }) })
      .locator('table.data-table tbody tr');
    await expect.poll(() => rows.count(), {
      message: 'rows in Active connections', timeout: 25_000,
    }).toBeGreaterThanOrEqual(EXPECTED_MIN_PEERS);
    await expect(rows.first()).toContainText(/Direct|Relayed/);
  });

  test('Discovered agents lists this node, and Known agents counts the same rows', async ({ page }) => {
    const rows = page
      .locator('.card')
      .filter({ has: page.locator('.card-title', { hasText: 'Discovered agents' }) })
      .locator('table.data-table tbody tr');
    await expect(rows.filter({ hasText: 'Self' }).first()).toBeVisible({ timeout: 25_000 });
    const known = page.locator('.stats-grid .stat-card').filter({ hasText: 'Known agents' }).locator('.stat-value');
    await expect(async () => {
      expect(Number((await known.innerText()).trim())).toBe(await rows.count());
    }).toPass({ timeout: 10_000 });
  });

  test('sits inside the app shell, like every other Observability tab', async ({ page }) => {
    await expect(page.locator('button[title="Toggle sidebar"]')).toHaveCount(1);
    await expect(page.locator('.v10-panel-left').first()).toBeVisible();
  });

  test('document.title is "DKG Node"', async ({ page }) => {
    await expect(page).toHaveTitle('DKG Node');
  });
});
