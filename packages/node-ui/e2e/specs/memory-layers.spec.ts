import { test, expect } from '../fixtures/rich.js';
import { sel } from '../helpers/selectors.js';
import { NAMED_SUBGRAPH, PRIMARY_CG, seedWmEntity } from '../helpers/real-node.js';

// `global-setup.ts` publishes one entity into PRIMARY_CG and shares one more in its named
// sub-graph, so Verifiable and Shared Working Memory always have a card to show. Nothing is
// staged in Working Memory; a test that needs a card there stages its own.
const PUBLISHED_ENTITY = 'E2E Pipeline';
const SHARED_ENTITY = `E2E SG ${NAMED_SUBGRAPH}`;

test.describe('Memory Layer Views (rc.12 project layer switcher)', () => {
  test.describe('Working Memory', () => {
    test.beforeEach(async ({ shell, leftPanel }) => {
      await shell.goto();
      await leftPanel.expandProject(PRIMARY_CG);
      await leftPanel.clickLayer(PRIMARY_CG, 'wm');
    });

    test('opens project tab for the primary Context Graph', async ({ centerPanel }) => {
      const tabs = await centerPanel.getTabNames();
      expect(tabs.some((t) => t.includes(PRIMARY_CG))).toBe(true);
    });

    test('WM layer switch button is active', async ({ page }) => {
      await expect(page.locator(`${sel.layer.switchBtn}[data-layer="wm"].active`)).toBeVisible();
    });

    test('layer expand tabs include Graph and Documents', async ({ page }) => {
      await expect(page.locator('.v10-layer-expand-tab').filter({ hasText: 'Graph' })).toBeVisible();
      await expect(page.locator('.v10-layer-expand-tab').filter({ hasText: 'Documents' })).toBeVisible();
    });

    test('layer view lists a staged entity and reports no read problem', async ({ shell, leftPanel, projectLayer }) => {
      const staged = await seedWmEntity(PRIMARY_CG);
      await shell.goto();
      await leftPanel.clickLayer(PRIMARY_CG, 'wm');
      await expect(projectLayer.entityCard(staged.label)).toBeVisible({ timeout: 20_000 });
      await expect(projectLayer.readProblem).toHaveCount(0);
    });
  });

  test.describe('Shared Working Memory', () => {
    test.beforeEach(async ({ shell, leftPanel }) => {
      await shell.goto();
      await leftPanel.expandProject(PRIMARY_CG);
      await leftPanel.clickLayer(PRIMARY_CG, 'swm');
    });

    test('SWM layer switch is reachable', async ({ page }) => {
      await expect(page.locator(`${sel.layer.switchBtn}[data-layer="swm"]`)).toBeVisible();
    });

    test('layer view lists the shared entity and reports no read problem', async ({ projectLayer }) => {
      await expect(projectLayer.entityCard(SHARED_ENTITY).first()).toBeVisible({ timeout: 20_000 });
      await expect(projectLayer.readProblem).toHaveCount(0);
    });
  });

  test.describe('Verifiable Memory', () => {
    test.beforeEach(async ({ shell, leftPanel }) => {
      await shell.goto();
      await leftPanel.expandProject(PRIMARY_CG);
      await leftPanel.clickLayer(PRIMARY_CG, 'vm');
    });

    test('VM layer switch is reachable', async ({ page }) => {
      await expect(page.locator(`${sel.layer.switchBtn}[data-layer="vm"]`)).toBeVisible();
    });

    test('VM layer lists the published entity and reports no read problem', async ({ page, projectLayer }) => {
      await expect(page.locator('.v10-layer-switch-btn[data-layer="vm"].active')).toBeVisible();
      await expect(projectLayer.entityCard(PUBLISHED_ENTITY).first()).toBeVisible({ timeout: 20_000 });
      await expect(projectLayer.readProblem).toHaveCount(0);
    });
  });

  // The other side of the "no read problem" checks here and in the other layer specs: when the
  // node can't answer the memory reads, the strip they look for does appear.
  test('a layer that could not be read says so, and Retry brings its entities back', async ({ page, shell, leftPanel, projectLayer }) => {
    const reads = '**/api/query';
    await page.route(reads, (route) => route.fulfill({
      status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Temporary test outage' }),
    }));
    await shell.goto();
    await leftPanel.clickLayer(PRIMARY_CG, 'vm');
    await expect(projectLayer.readProblem).toBeVisible({ timeout: 30_000 });
    await expect(projectLayer.readProblem).toContainText('Couldn’t load');
    await expect(projectLayer.entityCard(PUBLISHED_ENTITY)).toHaveCount(0);

    await page.unroute(reads);
    await projectLayer.readProblem.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(projectLayer.entityCard(PUBLISHED_ENTITY).first()).toBeVisible({ timeout: 30_000 });
    await expect(projectLayer.readProblem).toHaveCount(0);
  });
});
