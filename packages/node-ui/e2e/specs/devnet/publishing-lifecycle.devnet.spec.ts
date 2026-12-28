/**
 * Devnet-backed UI tests — run with `pnpm test:e2e`. The Playwright webServer
 * boots (or reuses) the devnet and starts Vite with DEVNET_NODE=1, so no manual
 * `scripts/devnet.sh start` is required.
 */
import { test, expect } from '../../fixtures/base.js';
import { waitForDevnetStatus, requireDevnetNode } from '../../helpers/devnet.js';
import { buildTestQuads, createWmAssertion } from '../../helpers/devnet-publish.js';
import { PRIMARY_CG } from '../../helpers/real-node.js';

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  await requireDevnetNode(test, 1);
  await waitForDevnetStatus(1);
});

test.describe('Publishing lifecycle (devnet)', () => {
  test('UI loads the devnet graph from the daemon', async ({ shell, leftPanel }) => {
    await shell.goto();
    await expect.poll(() => leftPanel.getProjectNames(), {
      message: 'context graphs in the left panel', timeout: 20_000,
    }).toContainEqual(expect.stringContaining(PRIMARY_CG));
  });

  test('operations view shows a finished publish', async ({ shell, leftPanel, page }) => {
    // global-setup publishes one entity through this node before any spec runs.
    await shell.goto();
    await leftPanel.openObservability();
    await expect(page.getByRole('heading', { name: 'Observability' })).toBeVisible();
    await page.getByTitle('Filter by operation type').selectOption('publish');
    const row = page.locator('table tbody tr').filter({ hasText: /publish/i }).filter({ hasText: 'Done' });
    await expect(row.first()).toBeVisible({ timeout: 20_000 });
  });

  test('API publish endpoint accepts WM assertion create', async () => {
    const stamp = Date.now();
    const res = await createWmAssertion({
      contextGraphId: PRIMARY_CG,
      name: `e2e-ui-${stamp}`,
      quads: buildTestQuads(PRIMARY_CG, stamp, `E2E UI Entity ${stamp}`),
      alsoShareSwm: false,
    });
    expect(res.ok, `WM create failed: ${res.status} ${res.body}`).toBe(true);
  });
});
