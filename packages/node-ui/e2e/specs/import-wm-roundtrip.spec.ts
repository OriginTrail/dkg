import { test, expect } from '../fixtures/rich.js';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { createVisibleDevnetContextGraph } from '../helpers/devnet-context-graph.js';

/**
 * Import → Working-Memory round-trip under the rc.17 uniform per-KA layout.
 *
 * Regression guard for the bug where `POST /wm/import-file` wrote the imported
 * triples to the LEGACY name-keyed graph (`…/{cg}/assertion/{addr}/{name}`)
 * instead of the per-KA `…/{cg}/_working_memory/{addr}/{number}` graph that the
 * WM view (and every WM panel/widget) actually reads — so a freshly imported
 * document showed ZERO content in Working Memory even though the bytes landed.
 *
 * This drives a REAL import through the UI and asserts the content surfaces
 * (entity card, triple count, graph), which is the user-visible contract. The
 * import goes into a context graph of its own, so nothing else can provide the
 * content the checks look for.
 */
test('a markdown import surfaces its entity, triples and graph in the WM layer', async ({
  page,
  shell,
  leftPanel,
  importFilesModal,
  projectLayer,
}) => {
  const stamp = Date.now();
  const title = `Roundtrip ${stamp}`;
  const cg = await createVisibleDevnetContextGraph(`import-roundtrip-${stamp}`, `Import roundtrip ${stamp}`);
  await shell.goto();
  await leftPanel.expandProject(cg.name);

  const dir = mkdtempSync(join(tmpdir(), 'e2e-wm-roundtrip-'));
  const fpath = join(dir, `roundtrip-${stamp}.md`);
  writeFileSync(
    fpath,
    `# ${title}\n\n## Drugs\n- Warfarin interacts with aspirin\n- Metformin treats diabetes\n- Ibuprofen relieves pain\n`,
  );

  // ── Import through the UI ────────────────────────────────────────────────
  await projectLayer.clickImport();
  await expect(importFilesModal.overlay).toBeVisible();
  await importFilesModal.selectFile(fpath);
  await expect(importFilesModal.importBtn).toBeEnabled();
  await importFilesModal.startImport();
  // The import is a real create→finalize→write; give the result panel room. The panel is
  // shown for a failed import too: its status is what says how it ended.
  await expect(importFilesModal.result).toBeVisible({ timeout: 60_000 });
  await expect(importFilesModal.result).toHaveAttribute('data-import-status', 'success');
  await importFilesModal.clickDone();

  // ── Working Memory must now show the imported content ─────────────────────
  await projectLayer.switchLayer('Working Memory');
  await expect(
    projectLayer.entityCard(title).first(),
    'the imported document is listed by its title',
  ).toBeVisible({ timeout: 20_000 });
  await expect(projectLayer.readProblem).toHaveCount(0);

  // ── The triple count must be positive (the "right amount of triples") ─────
  await expect.poll(async () => {
    const cells = await projectLayer.getStatStripCells();
    const triples = cells.find((c) => c.label.toLowerCase().includes('triple'));
    return Number((triples?.value ?? 'no triple count').replace(/,/g, ''));
  }, { message: 'triples counted in Working Memory', timeout: 20_000 }).toBeGreaterThan(0);

  // ── The document and its section are linked, so the graph draws them ──────
  await projectLayer.openLayerTab('Graph');
  await expect(page.locator('.v10-graph-canvas canvas').first()).toBeVisible({ timeout: 20_000 });
});
