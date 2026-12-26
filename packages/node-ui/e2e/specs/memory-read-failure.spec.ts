import type { Page } from '@playwright/test';
import { test, expect } from '../fixtures/rich.js';
import { createVisibleDevnetContextGraph } from '../helpers/devnet-context-graph.js';
import { NAMED_SUBGRAPH, PRIMARY_CG } from '../helpers/real-node.js';

/**
 * "There's nothing here" and "this couldn't be read" are different answers. When the node can't
 * answer a memory read, or its store is busy, the page has to say the second, and keep what it
 * already shows. The failing reads are answered here; everything else comes from the devnet.
 */
const MEMORY_READS = '**/api/query';
/** Shared into the graph by global-setup, so this layer is never really empty. */
const SHARED_ENTITY = `E2E SG ${NAMED_SUBGRAPH}`;
const SAYS_EMPTY = /No entities yet|No knowledge assets yet|Nothing published yet/i;

const saysEmpty = (page: Page) => page.locator('.v10-center-content .v10-memory-explorer').getByText(SAYS_EMPTY);

async function failMemoryReads(page: Page, body: Record<string, unknown>, headers: Record<string, string> = {}) {
  await page.route(MEMORY_READS, (route) => route.fulfill({
    status: 503, contentType: 'application/json', headers, body: JSON.stringify(body),
  }));
}

test.describe('Memory that could not be read', () => {
  // Without this, "doesn't say empty" below could pass because the words had changed.
  test('a graph with nothing in it says so on every layer, and reports no read problem', async ({ shell, leftPanel, projectLayer, page }) => {
    const stamp = Date.now();
    const graph = await createVisibleDevnetContextGraph(`empty-layers-${stamp}`, `Empty layers ${stamp}`);
    await shell.goto();
    for (const layer of ['wm', 'swm', 'vm'] as const) {
      await leftPanel.clickLayer(graph.name, layer);
      await expect(saysEmpty(page).first(), `${layer} says that it's empty`).toBeVisible({ timeout: 20_000 });
      await expect(projectLayer.readProblem).toHaveCount(0);
    }
  });

  test('a layer that could not be read is not called empty', async ({ shell, leftPanel, projectLayer, page }) => {
    await failMemoryReads(page, { error: 'Temporary test outage' });
    await shell.goto();
    for (const layer of ['vm', 'swm', 'wm'] as const) {
      await leftPanel.clickLayer(PRIMARY_CG, layer);
      await expect(projectLayer.readProblem).toBeVisible({ timeout: 30_000 });
      await expect(projectLayer.readProblem).toContainText('Couldn’t load');
      // Soft, so that one run names every layer that says it.
      await expect.soft(saysEmpty(page), `${layer} couldn't be read, so it can't say that it's empty`).toHaveCount(0);
    }
  });

  test('a busy store leaves the shared entities on the page with a notice, and Retry clears it', async ({ shell, leftPanel, projectLayer, page }) => {
    const card = projectLayer.entityCard(SHARED_ENTITY).first();
    await shell.goto();
    await leftPanel.clickLayer(PRIMARY_CG, 'swm');
    await expect(card).toBeVisible({ timeout: 20_000 });
    await expect(projectLayer.readProblem).toHaveCount(0);

    // What the node answers while its store has no room for another read.
    await failMemoryReads(page, {
      error: 'Store scheduler is temporarily busy; retry the request', code: 'STORE_SCHEDULER_BUSY', retryable: true, outcome: 'not_started',
    }, { 'Retry-After': '1' });
    await page.getByRole('button', { name: 'Refresh context graph' }).click();
    await expect(projectLayer.readProblem).toBeVisible({ timeout: 30_000 });
    await expect(card).toBeVisible();
    await expect(saysEmpty(page)).toHaveCount(0);

    await page.unroute(MEMORY_READS);
    await projectLayer.readProblem.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(projectLayer.readProblem).toHaveCount(0, { timeout: 30_000 });
    await expect(card).toBeVisible();
  });
});
