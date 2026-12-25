import { test, expect } from '../fixtures/rich.js';
import { sel } from '../helpers/selectors.js';
import { buildTestQuads, createWmAssertion } from '../helpers/devnet-publish.js';
import { createVisibleDevnetContextGraph } from '../helpers/devnet-context-graph.js';
import { NAMED_SUBGRAPH, PRIMARY_CG } from '../helpers/real-node.js';

test.describe('Graph presentation — memory layer views', () => {
  test.beforeEach(async ({ shell, leftPanel }) => {
    await shell.goto();
    await leftPanel.expandProject(PRIMARY_CG);
  });

  test('WM layer exposes Items and Graph tabs', async ({ projectLayer, page }) => {
    await projectLayer.switchLayer('Working Memory');
    await expect(page.locator('.v10-layer-expand-tab').filter({ hasText: /^Entities$|^Items$/ })).toBeVisible();
    await expect(page.locator('.v10-layer-expand-tab').filter({ hasText: 'Graph' })).toBeVisible();
  });

  test('SWM layer lists the shared entity and reports no read problem', async ({ projectLayer }) => {
    await projectLayer.switchLayer('Shared Working Memory');
    await expect(projectLayer.entityCard(`E2E SG ${NAMED_SUBGRAPH}`).first()).toBeVisible({ timeout: 20_000 });
    await expect(projectLayer.readProblem).toHaveCount(0);
  });

  test('VM layer shows verifiable memory hero and entity list', async ({ projectLayer, page }) => {
    await projectLayer.switchLayer('Verifiable Memory');
    await expect(page.locator('.v10-vm-hero-stats [data-stat-id="triples"] .v10-stat-strip-label')).toHaveText('Stored triples (data + provenance)', { timeout: 15_000 });
    await expect(projectLayer.entityCard('E2E Pipeline').first()).toBeVisible({ timeout: 20_000 });
    await expect(projectLayer.readProblem).toHaveCount(0);
  });
});

// A graph of its own: the canvas is only drawn for linked entities, and in the shared graph any
// other test's import could provide those.
test('WM layer lists staged entities, and its Graph tab draws the link between them', async ({ shell, leftPanel, projectLayer, page }) => {
  const stamp = Date.now();
  const cg = await createVisibleDevnetContextGraph(`graph-presentation-${stamp}`, `Graph presentation ${stamp}`);
  const from = buildTestQuads(cg.id, stamp, `Graph from ${stamp}`);
  const to = buildTestQuads(cg.id, stamp + 1, `Graph to ${stamp}`);
  const staged = await createWmAssertion({
    contextGraphId: cg.id,
    name: `graph-presentation-${stamp}`,
    quads: [...from, ...to, {
      subject: from[0]!.subject,
      predicate: 'http://schema.org/relatedLink',
      object: to[0]!.subject,
      graph: from[0]!.graph,
    }],
  });
  expect(staged.ok, `staging the two entities failed: ${staged.status} ${staged.body}`).toBe(true);

  await shell.goto();
  await leftPanel.expandProject(cg.name);
  await projectLayer.switchLayer('Working Memory');
  await expect(projectLayer.entityCard(`Graph from ${stamp}`)).toBeVisible({ timeout: 20_000 });
  await expect(projectLayer.entityCard(`Graph to ${stamp}`)).toBeVisible();
  await expect(projectLayer.readProblem).toHaveCount(0);

  await projectLayer.openLayerTab('Graph');
  await expect(page.locator('.v10-graph-canvas canvas').first()).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('Connected graph appears when this layer has linked entities.')).toHaveCount(0);
});

test.describe('Graph presentation — subgraph detail', () => {
  test('subgraph detail shows cross-layer strip after chip select', async ({ shell, leftPanel, projectLayer, subgraphBar, page }) => {
    await shell.goto();
    await leftPanel.expandProject(PRIMARY_CG);
    await projectLayer.switchLayer('Subgraphs');
    await subgraphBar.waitForBar();
    // Select the first concrete scope (a registered sub-graph or the Root chip);
    // the seeded entity lands in a real scope rather than the mock "entities" one.
    await subgraphBar.clickFirstScopeChip();
    await expect(page.locator(sel.subgraph.crossLayerStrip)).toBeVisible({ timeout: 15_000 });
  });

  test('subgraph Graph tab shows the seeded entity', async ({ shell, leftPanel, projectLayer, subgraphBar, page }) => {
    await shell.goto();
    await leftPanel.expandProject(PRIMARY_CG);
    await projectLayer.switchLayer('Subgraphs');
    await subgraphBar.waitForBar();
    await subgraphBar.clickChip(NAMED_SUBGRAPH);
    await expect(page.locator(sel.subgraph.detail)).toBeVisible();
    await projectLayer.openLayerTab('Graph');
    // The seeded entity has no links, so the graph lists it beside the canvas instead of drawing it.
    await expect(
      page.locator('.v10-graph-singleton-item').filter({ hasText: `E2E SG ${NAMED_SUBGRAPH}` }).first(),
    ).toBeVisible({ timeout: 20_000 });
  });
});
