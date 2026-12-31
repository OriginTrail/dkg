import { test, expect } from '../fixtures/base.js';

test.describe('Operations View (rc.12 Observability)', () => {
  test.beforeEach(async ({ shell, leftPanel }) => {
    await shell.goto();
    await leftPanel.openObservability();
  });

  test('Observability tab opens in center panel', async ({ centerPanel }) => {
    const tabs = await centerPanel.getTabNames();
    expect(tabs).toContain('Observability');
  });

  test('heading reads "Observability"', async ({ page }) => {
    await expect(page.getByRole('heading', { name: 'Observability', level: 1 })).toBeVisible();
  });

  test('shows description text', async ({ page }) => {
    await expect(page.getByText('Track operation performance, phases, and errors')).toBeVisible();
  });

  test('four sub-tabs are rendered', async ({ page }) => {
    await expect(page.locator('button').filter({ hasText: 'All operations' })).toBeVisible();
    await expect(page.locator('button').filter({ hasText: 'Hardware' })).toBeVisible();
    await expect(page.locator('button').filter({ hasText: 'Logs' })).toBeVisible();
    await expect(page.locator('button').filter({ hasText: 'Errors' })).toBeVisible();
  });

  test('type filter dropdown has operation types', async ({ page }) => {
    const select = page.getByTitle('Filter by operation type');
    await expect(select).toBeVisible();
    expect(await select.locator('option').count()).toBeGreaterThan(1);
  });

  test('type filter includes specific operation types', async ({ page }) => {
    const select = page.getByTitle('Filter by operation type');
    const html = await select.innerHTML();
    expect(html).toContain('publish');
    expect(html).toContain('query');
    expect(html).toContain('sync');
    expect(html).toContain('gossip');
  });

  test('status filter dropdown has status options', async ({ page }) => {
    const statusSelect = page.locator('select.input').filter({ has: page.locator('option', { hasText: 'All statuses' }) });
    await expect(statusSelect).toBeVisible();
    const texts: string[] = [];
    const options = statusSelect.locator('option');
    for (let i = 0; i < await options.count(); i++) {
      texts.push((await options.nth(i).textContent())!.trim());
    }
    expect(texts).toContain('All statuses');
    expect(texts).toContain('Done');
    expect(texts).toContain('Failed');
  });

  test('Operation ID search input accepts text', async ({ page }) => {
    const input = page.locator('input[placeholder*="Operation ID"]');
    await input.fill('op-123');
    expect(await input.inputValue()).toBe('op-123');
  });

  test('PHASES section lists operation phases', async ({ page }) => {
    // The "Phases" legend (a flex row of phase labels) is distinct from the
    // operations table's "Phases" column <th>, which only renders once real
    // operations exist. Scope to the legend (the only "Phases" <span>) so the
    // assertion is stable regardless of how many operations the node recorded.
    const legend = page.locator('span').filter({ hasText: /^Phases$/ }).locator('xpath=..');
    await expect(legend).toBeVisible();
    await expect(legend.getByText('Prepare', { exact: true })).toBeVisible();
    await expect(legend.getByText('Broadcast', { exact: true })).toBeVisible();
    await expect(legend.getByText('Verify', { exact: true })).toBeVisible();
  });

  test('operations list shows the publish the setup made', async ({ page }) => {
    // global-setup publishes one entity through this node before any spec runs.
    await page.getByTitle('Filter by operation type').selectOption('publish');
    await expect(page.locator('table tbody tr').first()).toContainText(/publish/i, { timeout: 20_000 });
    await expect(page.getByText('No operations recorded')).toHaveCount(0);
  });

  test('switching to Hardware sub-tab shows hardware metrics shell', async ({ page }) => {
    await page.locator('button').filter({ hasText: 'Hardware' }).click();
    await expect(page.getByText(/CPU|Memory|Disk/i).first()).toBeVisible();
  });

  test('switching to Logs sub-tab shows log viewer controls', async ({ page }) => {
    await page.locator('button').filter({ hasText: 'Logs' }).click();
    // The `daemon.log` header control is always present.
    await expect(page.getByText('daemon.log')).toBeVisible();
    // A live node writes a real daemon log, so the viewer must render tail
    // lines and NOT the empty state. We can't anchor on a fixed mock line
    // (the network/timestamps are environment-specific), so assert the
    // wired-up contract: the empty state is absent and the viewer header
    // reports a positive line count. A broken /api/node-log surfaces here.
    await expect(page.getByText('No log lines found')).toHaveCount(0);
    // The viewer header renders "<N> lines" in a <span>. Scope to span so the
    // assertion doesn't match the tail-size <option>200 lines</option> control.
    await expect(page.locator('span').filter({ hasText: /^\d+ lines\b/ }).first()).toBeVisible({ timeout: 15_000 });
  });

  test('Logs sub-tab has level filter dropdown', async ({ page }) => {
    await page.locator('button').filter({ hasText: 'Logs' }).click();
    const levelSelect = page.getByRole('combobox', { name: 'Log level', exact: true });
    await expect(levelSelect).toBeVisible();
    await expect(levelSelect.locator('option[value="all"]')).toHaveText('All levels');
  });

  test('Logs sub-tab has refresh button', async ({ page }) => {
    await page.locator('button').filter({ hasText: 'Logs' }).click();
    await expect(page.getByRole('button', { name: 'Refresh', exact: true })).toBeVisible();
  });

  test('switching to Errors sub-tab renders the errors surface', async ({ page }) => {
    await page.locator('button').filter({ hasText: 'Errors' }).click();
    // A real node may or may not have logged errors in the window, so accept
    // either the no-errors message or a rendered error list — the durable
    // contract is that the Errors surface (Error Hotspots) renders.
    await expect(page.getByText('Error hotspots')).toBeVisible();
  });

  test('Errors sub-tab reads the time range that is chosen', async ({ page }) => {
    await page.locator('button').filter({ hasText: 'Errors' }).click();
    const period = page.getByRole('combobox', { name: 'Period', exact: true });
    await expect(period).toHaveValue('24h');
    const read = page.waitForRequest((request) => {
      const url = new URL(request.url());
      return url.pathname.endsWith('/api/error-hotspots')
        && url.searchParams.get('periodMs') === String(7 * 24 * 60 * 60_000);
    }, { timeout: 15_000 });
    await period.selectOption('7d');
    await read;
    await expect(period).toHaveValue('7d');
  });

  test('shows an operations total count', async ({ page }) => {
    // The setup's publish is counted, so the total is never 0.
    await expect(page.getByText(/\b[1-9]\d* total/).first()).toBeVisible({ timeout: 20_000 });
  });

  test('Observability tab is closable', async ({ centerPanel }) => {
    expect(await centerPanel.isTabClosable('Observability')).toBe(true);
  });
});
