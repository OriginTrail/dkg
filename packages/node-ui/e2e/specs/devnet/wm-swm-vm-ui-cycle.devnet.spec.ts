/**
 * UI-driven WM → SWM → VM lifecycle against a live devnet.
 *
 * Unlike `wm-swm-vm-lifecycle.devnet.spec.ts` (which drives the pipeline over
 * the HTTP API), this spec exercises the REAL user journey through the browser:
 *
 *   1. Import a Markdown file into Working Memory via the Import modal.
 *   2. Click the Promote control to move WM → SWM.
 *   3. Click the Publish control to move SWM → VM.
 *
 * It asserts BOTH that the UI is functional AND — the critical part — that the
 * triples actually migrate across layers, verified by per-graph SPARQL counts
 * (surface-independent, so the spec doesn't depend on which layer-view variant
 * renders the buttons).
 *
 * WHY THIS REPRODUCES THE BUG: the fixture is a Markdown doc that the
 * deterministic extractor turns into one NAMED root entity plus BLANK-NODE
 * section subjects. Promote's WM-cleanup deletes those blank-node-bearing
 * triples; on the rc.15 fresh-install default backend (oxigraph-server, which
 * devnet nodes 1-2 now run) a `DELETE DATA` with blank nodes is rejected, so a
 * pre-fix promote left WM populated and surfaced a "nothing was shared" no-op
 * in the UI. The blank-node-safe adapter `delete()` is what makes this
 * spec go green.
 *
 * Run: `pnpm test:e2e` — the Playwright webServer boots (or reuses) the devnet.
 */
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { test, expect } from '../../fixtures/base.js';
import type { Page } from '@playwright/test';
import {
  waitForDevnetStatus,
  requireDevnetPrecondition,
  requireDevnetNode,
  devnetApiFetch,
} from '../../helpers/devnet.js';
import { createVisibleDevnetContextGraph } from '../../helpers/devnet-context-graph.js';
import { listContextGraphs } from '../../helpers/devnet-publish.js';
import {
  findWmAssertion,
  namedRootsInGraph,
  countTriplesInGraph,
  countBlankNodeTriplesInGraph,
  countRootInSharedMemory,
  countRootInVmScope,
  readMemoryLayerMarker,
} from '../../helpers/layer-counts.js';

const __dir = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(__dir, '..', '..', 'fixtures', 'single-entity-fixture.md');
// The import modal sanitizes the filename into the assertion name
// (`[^a-zA-Z0-9._-]` → `_`), so the dot in `.md` is preserved and the WM
// assertion graph URI contains this substring.
const FIXTURE_NAME_PART = 'single-entity-fixture';
/** The title the extractor takes from the fixture; the entity's card shows it. */
const FIXTURE_TITLE = 'Migrate To NPM';

test.describe.configure({ mode: 'serial' });

const run: {
  cgId?: string;
  cgName?: string;
  dataGraph?: string;
  markerUri?: string;
  rootUri?: string;
} = {};

test.beforeAll(async () => {
  await requireDevnetNode(test, 1);
  await waitForDevnetStatus(1);

  // HARD precondition (NOT a skip): this spec only reproduces #996 on a
  // SPARQL-over-HTTP backend. If node 1 isn't on `oxigraph-server`, the
  // blank-node DELETE-DATA path is never exercised and the spec would pass
  // trivially — the exact silent-degradation trap that hid the bug in rc.16.
  // Fail loudly so the devnet backend wiring (scripts/devnet.sh: node 1-2 →
  // oxigraph-server) can never regress unnoticed.
  const statusRes = await devnetApiFetch('/api/status', { nodeNum: 1 });
  const status = (await statusRes.json()) as { storeBackend?: string };
  expect(
    status.storeBackend,
    'node 1 must run the oxigraph-server backend for this spec to exercise #996 ' +
      '(set in scripts/devnet.sh); got a non-SPARQL-over-HTTP backend instead',
  ).toBe('oxigraph-server');

  // Devnet-HEALTH gate (unchanged intent): a settled CI devnet always has the
  // seeded primary CG registered by global-setup, so an empty list means a
  // partitioned mesh / dropped CG — keep failing loudly (CI) / skipping (local).
  // `/api/status` answering does NOT prove the seed finished, so on a cold boot
  // `listContextGraphs()` can briefly return []; poll a bounded window before
  // deciding. This spec works in its OWN dedicated CG, provisioned below (#1464);
  // the gate is purely a "the devnet booted correctly" health check.
  let cgs = await listContextGraphs(1);
  if (cgs.length === 0) {
    const deadline = Date.now() + 30_000;
    while (cgs.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1_000));
      cgs = await listContextGraphs(1);
    }
  }
  requireDevnetPrecondition(test, cgs.length === 0, 'No context graphs on devnet');

  // A dedicated CG keeps other specs' WM assertions out of promote-all (#1464).
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const dedicatedCgId = `wm-swm-ui-cycle-1464-${stamp}`;
  const dedicatedCgName = `WM-SWM UI Cycle 1464 ${stamp}`;
  await createVisibleDevnetContextGraph(dedicatedCgId, dedicatedCgName);

  run.cgId = dedicatedCgId;
  run.cgName = dedicatedCgName;
});

async function openProjectTab(page: Page, name: string) {
  await page
    .locator('.v10-panel-left')
    .first()
    .locator('.v10-tree-section-header')
    .filter({ hasText: name })
    .first()
    .click();
}

async function openImportModal(page: Page) {
  const importBtn = page.locator('button[aria-label="Import into context graph"]');
  await expect(importBtn).toBeVisible({ timeout: 10_000 });
  await importBtn.click();
}

// #1464 — pruned the dead `.or()` fallbacks: the list-*/mlv-* testids exist nowhere in the
// codebase; only the widget surface renders. Keeping them made the readers surface-agnostic in
// name only and muddied WHICH component actually rendered.
function promoteControl(page: Page) {
  return page.getByTestId('widget-promote-all-btn');
}

function publishControl(page: Page) {
  return page.getByTestId('widget-publish-vm-btn');
}

/** The SUCCESS banner text (empty if none). */
async function successText(page: Page): Promise<string> {
  const el = page.getByTestId('layer-action-result');
  return (await el.count()) ? ((await el.first().textContent()) ?? '') : '';
}

/** #1464 — the ERROR banner text (empty if none), now on a DISTINCT testid from success so a
 *  thrown promote can't be read as a successful result. */
async function errorText(page: Page): Promise<string> {
  const el = page.getByTestId('layer-action-error');
  return (await el.count()) ? ((await el.first().textContent()) ?? '') : '';
}

test.describe('WM → SWM → VM via the UI', () => {
  test('imports a Markdown file into Working Memory', async ({ shell, leftPanel, page, importFilesModal }) => {
    await shell.goto();
    await expect(async () => {
      const names = await leftPanel.getProjectNames();
      expect(names.length).toBeGreaterThan(0);
    }).toPass({ timeout: 12_000, intervals: [250, 500, 1000] });

    await openProjectTab(page, run.cgName!);
    await openImportModal(page);
    await expect(importFilesModal.overlay).toBeVisible();

    await importFilesModal.selectFile(FIXTURE);
    expect(await importFilesModal.isImportDisabled()).toBe(false);
    await importFilesModal.startImport();

    // Import result surfaces with a non-zero extracted-triple count.
    const result = page.getByTestId('import-result');
    await expect(result).toBeVisible({ timeout: 30_000 });
    await expect(result).toHaveAttribute('data-import-status', 'success');
    const triples = Number(await result.getAttribute('data-import-triples'));
    expect(triples, 'extractor wrote >0 triples for the fixture').toBeGreaterThan(0);
    await importFilesModal.clickDone();

    // The assertion now exists in WM. Discover its data graph + marker URI.
    await expect(async () => {
      const a = await findWmAssertion(run.cgId!, FIXTURE_NAME_PART);
      run.dataGraph = a.dataGraphUri;
      run.markerUri = a.markerUri;
    }).toPass({ timeout: 20_000, intervals: [500, 1000, 2000] });

    const roots = await namedRootsInGraph(run.cgId!, run.dataGraph!);
    expect(roots.length, 'fixture extracts exactly one named root entity').toBe(1);
    run.rootUri = roots[0];

    // Pre-promote invariants: the WM assertion holds content INCLUDING
    // blank-node section subjects, and SWM has none of it yet.
    expect(await countTriplesInGraph(run.cgId!, run.dataGraph!)).toBeGreaterThan(0);
    expect(
      await countBlankNodeTriplesInGraph(run.cgId!, run.dataGraph!),
      'fixture must contain blank-node section triples (the bug trigger)',
    ).toBeGreaterThan(0);
    expect(await countRootInSharedMemory(run.cgId!, run.rootUri!)).toBe(0);
    expect(await readMemoryLayerMarker(run.cgId!, run.markerUri!)).toBe('WM');
  });

  test('promotes WM → SWM via the UI and the triples actually migrate', async ({ shell, page }) => {
    expect(run.dataGraph && run.rootUri, 'the import step has to set the assertion and its root entity').toBeTruthy();
    await shell.goto();
    await openProjectTab(page, run.cgName!);

    // Switch to the Working Memory layer where the promote control lives.
    await page.locator('button.v10-layer-switch-btn[data-layer="wm"]').first().click();

    const promote = promoteControl(page);
    await expect(promote).toBeVisible({ timeout: 15_000 });
    await promote.click();

    // #1464 — POSITIVE success contract: wait for an outcome, assert NO error banner is present
    // (surfacing its server-tagged text so the throwing step is NAMED in CI), then assert that
    // the banner says one asset was shared. The "nothing was newly shared" no-op is a success
    // banner too, so the count in the sentence is what tells the two apart.
    await expect(async () => {
      const err = await errorText(page);
      expect(err, `promote FAILED — error banner: "${err}"`).toBe('');
      const ok = await successText(page);
      expect(ok, 'the promote must report that it shared the one asset').toMatch(
        /Shared 1 complete Knowledge Asset to Shared Memory/,
      );
    }).toPass({ timeout: 20_000, intervals: [500, 1000, 2000] });

    // Migration contract: the assertion's content left WM (blank nodes included), landed in the
    // count-visible SWM graph (root + skolemized children), and the marker flipped to SWM.
    // #1464 — on persistent count-0, DISAMBIGUATE instead of failing on a bare 0: capture the
    // WM-drain + marker so the failure classifies itself — WM intact/marker=WM ⇒ a pre-insert
    // throw (root never written); WM drained/marker=SWM but count 0 ⇒ the root committed but is
    // not enumerated by the count query (graph-set-index staleness or the bare-bucket exclusion).
    await expect(async () => {
      const count = await countRootInSharedMemory(run.cgId!, run.rootUri!);
      if (count > 0) return;
      const wmBlankNodes = await countBlankNodeTriplesInGraph(run.cgId!, run.dataGraph!);
      const marker = await readMemoryLayerMarker(run.cgId!, run.markerUri!);
      expect(
        count,
        `root not in count-visible SWM. disambiguation → WM-blank-node-triples=${wmBlankNodes} (0=WM drained), ` +
        `marker=${marker}: {WM,>0}⇒pre-insert throw (root never landed); {SWM,0}⇒committed-but-unenumerated/bare-bucket (see #1464 plan)`,
      ).toBeGreaterThan(0);
    }).toPass({ timeout: 20_000, intervals: [500, 1000, 2000] });

    expect(
      await countBlankNodeTriplesInGraph(run.cgId!, run.dataGraph!),
      'all blank-node triples must be removed from the WM assertion graph',
    ).toBe(0);
    expect(await readMemoryLayerMarker(run.cgId!, run.markerUri!)).toBe('SWM');
  });

  // The graph was created locally and is not on chain yet: the daemon registers it as part of
  // the first publish, so this is also the path a user takes with a brand-new graph.
  test('publishes SWM → VM via the UI and the entity lands in Verifiable Memory', async ({ shell, page }) => {
    // One registration and one publish on the chain, each waiting for its confirmations.
    test.setTimeout(240_000);
    expect(run.rootUri, 'the import step has to set the root entity').toBeTruthy();
    expect(
      await countRootInVmScope(run.cgId!, run.rootUri!),
      'the entity must not be in Verifiable Memory before the publish',
    ).toBe(0);
    await shell.goto();
    await openProjectTab(page, run.cgName!);

    // Switch to the Shared Working Memory layer where Publish lives.
    await page.locator('button.v10-layer-switch-btn[data-layer="swm"]').first().click();
    const card = page.locator('.v10-entity-card').filter({ hasText: FIXTURE_TITLE }).first();
    await expect(card, 'the shared entity is listed before the publish').toBeVisible({ timeout: 15_000 });

    const publish = publishControl(page);
    await expect(publish).toBeVisible({ timeout: 15_000 });
    await publish.click();

    // The outcome line only appears once the daemon has answered. An error uses a testid of its
    // own; a partial publish or an unknown on-chain outcome is a warning, not a success.
    const outcome = page.locator('[data-testid="layer-action-result"], [data-testid="layer-action-error"]').first();
    await expect(outcome, 'the publish must report an outcome').toBeVisible({ timeout: 120_000 });
    expect(await errorText(page), 'the publish must not end in the error line').toBe('');
    await expect(outcome).toHaveAttribute('data-tone', 'success');
    await expect(outcome).toContainText(/Published 1 knowledge asset to Verifiable Memory/);

    // The node holds the entity in Verifiable Memory …
    await expect.poll(() => countRootInVmScope(run.cgId!, run.rootUri!), {
      message: 'triples of the published entity in Verifiable Memory',
      timeout: 30_000,
      intervals: [1000, 2000, 5000],
    }).toBeGreaterThan(0);

    // … and the page shows it there.
    await page.locator('button.v10-layer-switch-btn[data-layer="vm"]').first().click();
    await expect(page.locator('button.v10-layer-switch-btn[data-layer="vm"].active').first()).toBeVisible();
    await expect(page.locator('.v10-vm-hero').first()).toBeVisible({ timeout: 30_000 });
    await expect(card, 'the published entity is listed in Verifiable Memory').toBeVisible({ timeout: 30_000 });
  });
});
