import { test, expect } from '../fixtures/base.js';

test.describe('Bottom Panel', () => {
  test.beforeEach(async ({ shell }) => {
    await shell.goto();
  });

  test('starts in collapsed state', async ({ bottomPanel }) => {
    expect(await bottomPanel.isCollapsed()).toBe(true);
  });

  test('has two tabs: Node log, Transactions', async ({ bottomPanel }) => {
    // The PanelBottom component ships exactly two tabs. The legacy
    // `Agent Runs` + `SPARQL` placeholders were removed once those flows
    // moved into the Operations and Memory views, and the `Gossip` tab was
    // retired (libp2p/GossipSub traffic stays in the Node log). The
    // assertion is intentionally exact-match so that re-adding tabs
    // without updating the spec is caught as a regression.
    const names = (await bottomPanel.getTabNames()).map((n) => n.trim());
    expect(names).toEqual(['Node log', 'Transactions']);
  });

  test('Node log is the default active tab', async ({ bottomPanel }) => {
    const active = await bottomPanel.getActiveTabName();
    expect(active?.trim()).toBe('Node log');
  });

  test('expanding shows Node log content with filter input', async ({ bottomPanel, page }) => {
    await bottomPanel.toggle();
    const filter = page.locator('input[placeholder="Filter logs..."]');
    await expect(filter).toBeVisible();
  });

  test('log lines contain timestamps OR log-level markers', async ({ bottomPanel, page }) => {
    await bottomPanel.toggle();
    await page.locator('.v10-log-line').first().waitFor({ state: 'visible', timeout: 15_000 });
    // Wait for a short tail-buffer so we have multiple lines to sample.
    await page.locator('.v10-log-line').nth(1).waitFor({ state: 'visible', timeout: 5_000 }).catch(() => {});
    const lines = await bottomPanel.getLogLines();
    expect(lines.length).toBeGreaterThan(0);
    // Live devnet logs interleave structured operation logs (with
    // ISO-8601 stamps) AND raw daemon stderr (no stamps but with
    // INFO/DEBUG/WARN/ERROR markers). Either signal is sufficient
    // proof the line is a real daemon log and not just an empty DOM
    // node — assert the union, not the intersection.
    const hasTimestamp = lines.some((l) => /\d{4}-\d{2}-\d{2}/.test(l));
    const hasLevel = lines.some((l) => /INFO|DEBUG|WARN|ERROR/.test(l));
    expect(hasTimestamp || hasLevel).toBe(true);
  });

  test('Transactions tab lists the publish the setup made', async ({ bottomPanel, page }) => {
    // global-setup publishes one entity through this node, so the panel's window of the last
    // six hours is never empty here.
    await bottomPanel.toggle();
    await bottomPanel.switchTab('Transactions');
    const publish = page.locator('.v10-bottom-content table.v10-bottom-table tr.v10-bottom-op-row')
      .filter({ has: page.locator('.v10-bottom-td-op', { hasText: /^publish/ }) });
    // The panel reads again every 10 s.
    await expect(publish.first()).toBeVisible({ timeout: 25_000 });
  });

  test('switching tabs updates active state', async ({ bottomPanel }) => {
    await bottomPanel.toggle();
    await bottomPanel.switchTab('Transactions');
    const active = await bottomPanel.getActiveTabName();
    expect(active?.trim()).toBe('Transactions');
  });

  test('collapsing hides content area', async ({ bottomPanel }) => {
    await bottomPanel.toggle();
    expect(await bottomPanel.isCollapsed()).toBe(false);
    await bottomPanel.toggle();
    expect(await bottomPanel.isCollapsed()).toBe(true);
  });

  test('log filter input filters the displayed log lines (server-side q)', async ({ bottomPanel, page }) => {
    // The Node log filter is applied SERVER-SIDE: typing re-fetches
    // `/api/node-log?q=<filter>` and the daemon returns only matching lines
    // (see NodeLogContent.load). The old "BUG: filter doesn't filter" note was
    // a mock-era artifact — the stub ignored `q`. Against the real daemon the
    // filter works.
    //
    // Comparing line counts before/after a substring filter is racy on a live
    // daemon (dozens of lines/sec keep arriving). Instead filter by a token
    // that CANNOT appear in any log line and assert the view collapses to the
    // deliberate empty state — deterministic proof the `q` round-trip filtered.
    await bottomPanel.toggle();
    await page.locator('.v10-log-line').first().waitFor({ state: 'visible', timeout: 15_000 });
    await bottomPanel.filterLogs('zzz-no-log-line-can-ever-contain-this-token-zzz');
    // The filter change triggers a refetch; poll for the empty-state line.
    await expect(page.getByText('No log output', { exact: true })).toBeVisible({ timeout: 10_000 });

    // Clearing the filter must restore real log lines (the round-trip is
    // reversible, not a one-way dead end). The empty-state placeholder is
    // itself a `.v10-log-line`, so assert the placeholder is GONE rather than
    // counting lines.
    await bottomPanel.filterLogs('');
    await expect(page.getByText('No log output', { exact: true })).toBeHidden({ timeout: 10_000 });
  });

  test('the Node log keeps reading: a line written later replaces the first answer', async ({ bottomPanel, page }) => {
    // A quiet daemon may write nothing for a while, so the answers are prepared: one new line
    // per read. The other tests here read the daemon's own log.
    let reads = 0;
    await page.route(/\/api\/node-log(\?|$)/, (route) => {
      reads += 1;
      const lines = Array.from({ length: reads }, (_, i) => `2030-01-01 00:00:0${i % 10} INFO prepared line ${i + 1}`);
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ lines, totalSize: 1 }) });
    });
    await bottomPanel.toggle();
    // The panel reads every 3 s.
    await expect(page.locator('.v10-log-line').filter({ hasText: /prepared line 1$/ })).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('.v10-log-line').filter({ hasText: /prepared line 3$/ })).toBeVisible({ timeout: 20_000 });
  });

  test('multiple distinct log lines appear (real daemon emits varied output)', async ({ bottomPanel, page }) => {
    // The earlier assertion required BOTH `INFO` and `DEBUG` substrings
    // — but a quiet daemon may not emit both within the 5s window. The
    // durable invariant is: the tail surfaces > 1 *distinct* line, which
    // proves the live tail isn't mirroring a single static row.
    await bottomPanel.toggle();
    await page.locator('.v10-log-line').first().waitFor({ state: 'visible', timeout: 15_000 });
    await page.locator('.v10-log-line').nth(1).waitFor({ state: 'visible', timeout: 5_000 }).catch(() => {});
    const lines = await bottomPanel.getLogLines();
    const distinct = new Set(lines.map((l) => l.trim()));
    expect(distinct.size).toBeGreaterThan(1);
  });
});
