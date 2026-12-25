import { test, expect } from '../fixtures/rich.js';
// Use the SECONDARY (isolation) CG: the global-setup seeds PRIMARY_CG and the
// import specs upload documents into it on the shared devnet, so PRIMARY_CG's
// Documents tab is no longer empty. SECONDARY_CG is registered but never seeded
// or imported into, so the "no documents" empty state is deterministic.
import { createVisibleDevnetContextGraph } from '../helpers/devnet-context-graph.js';
import { SECONDARY_CG, seedWmEntity } from '../helpers/real-node.js';

test.describe('Document preview', () => {
  test.beforeEach(async ({ shell, leftPanel, page }) => {
    await shell.goto();
    await leftPanel.expandProject(SECONDARY_CG);
    await page.locator('[data-layer="wm"]').click();
    await page.locator('.v10-layer-expand-tab').filter({ hasText: 'Documents' }).click();
  });

  test('Documents tab is reachable on WM layer', async ({ page }) => {
    await expect(page.locator('.v10-layer-expand-tab.active').filter({ hasText: 'Documents' })).toBeVisible();
  });

  test('Documents tab shows empty state without error when no docs seeded', async ({ page, shell, leftPanel, projectLayer }) => {
    // The tab says "no documents" while the memory is still being read, too. So a graph of its
    // own gets one entity that isn't a document: once that is listed, the read is in.
    const stamp = Date.now();
    const cg = await createVisibleDevnetContextGraph(`no-documents-${stamp}`, `No documents ${stamp}`);
    const staged = await seedWmEntity(cg.id);
    await shell.goto();
    await leftPanel.clickLayer(cg.name, 'wm');
    await expect(projectLayer.entityCard(staged.label)).toBeVisible({ timeout: 20_000 });
    await projectLayer.openLayerTab('Documents');
    await expect(page.getByText(/No documents in this layer yet/i)).toBeVisible();
    await expect(projectLayer.readProblem).toHaveCount(0);
  });
});
