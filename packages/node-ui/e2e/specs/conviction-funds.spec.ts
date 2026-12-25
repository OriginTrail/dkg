import { test, expect } from '../fixtures/rich.js';
import { formatPcaTrac } from '../../src/ui/components/Pca/format.js';
import { bpsToPercent } from '../../src/ui/lib/format.js';
import { createVisibleDevnetContextGraph } from '../helpers/devnet-context-graph.js';
import { coverPublishingWallets, ownedPca, readPca } from '../helpers/devnet-pca.js';
import { buildTestQuads, createWmAssertion } from '../helpers/devnet-publish.js';

/**
 * What a Publishing Conviction Account (PCA) does with its TRAC: the owner adds funds, and a
 * publish by an approved wallet is paid from it at a discount. Both send transactions on the
 * devnet, so they say `@mutating`; each uses whatever PCA the node owns, or makes one.
 */
test.describe('Publisher Conviction: funds and discount', () => {
  test('adding funds @mutating: the buffer grows by the amount entered, on chain and on the page', async ({ shell, conviction }) => {
    const pca = await ownedPca();
    const before = await readPca(pca);

    await shell.goto();
    await conviction.seedTrackedIds([pca]);
    await conviction.open();
    await conviction.accountRow(pca).getByRole('button', { name: 'Manage' }).click();
    const buffer = conviction.detail.locator('[data-stat-id="buffer"] .v10-stat-strip-value');
    await expect(buffer).toHaveText(`${formatPcaTrac(before.topUpBufferTrac)} TRAC`, { timeout: 30_000 });

    await conviction.topUpInput.fill('137');
    await conviction.topUpBtn.click();
    await expect(conviction.actionResult).toContainText('Added 137 TRAC.', { timeout: 90_000 });

    const added = 137n * 10n ** 18n;
    await expect.poll(async () => String(BigInt((await readPca(pca)).topUpBuffer) - BigInt(before.topUpBuffer)), {
      message: 'what the chain added to the buffer, in wei', timeout: 30_000,
    }).toBe(String(added));
    await expect(buffer).toHaveText(`${formatPcaTrac(Number(before.topUpBufferTrac) + 137)} TRAC`, { timeout: 30_000 });
    // The form is empty again, so a second press can't add the amount twice.
    await expect(conviction.topUpBtn).toBeDisabled();
  });

  test('publishing with an approved wallet @mutating: the PCA pays at its discount, and the page says so', async ({ shell, conviction, leftPanel, projectLayer, page }) => {
    // Two or three approvals and a publish, each waiting for its transaction.
    test.setTimeout(240_000);
    const stamp = Date.now();
    const graph = await createVisibleDevnetContextGraph(`pca-publish-${stamp}`, `PCA publish ${stamp}`);
    const entity = `Discounted entity ${stamp}`;
    const shared = await createWmAssertion({
      contextGraphId: graph.id, name: `pca-publish-${stamp}`, quads: buildTestQuads(graph.id, stamp, entity), alsoShareSwm: true,
    });
    expect(shared.ok, `sharing the entity failed: ${shared.status} ${shared.body}`).toBe(true);

    const covered = await coverPublishingWallets(await ownedPca());
    try {
      const allowances = new Map(await Promise.all(
        covered.accountIds.map(async (id) => [id, BigInt((await readPca(id)).remainingAllowance)] as const),
      ));
      await shell.goto();
      await conviction.seedTrackedIds(covered.accountIds);
      await leftPanel.clickLayer(graph.name, 'swm');
      await expect(projectLayer.entityCard(entity)).toBeVisible({ timeout: 20_000 });
      await expect(conviction.eligibilityChip).toHaveAttribute('data-verdict', 'eligible', { timeout: 45_000 });

      const answer = page.waitForResponse((res) => new URL(res.url()).pathname.endsWith('/vm/publish'), { timeout: 150_000 });
      await page.getByTestId('widget-publish-vm-btn').click();
      const published = await answer;
      expect(published.ok(), `the publish was answered ${published.status()}: ${await published.text()}`).toBe(true);
      const { convictionCostCovered: cost } = (await published.json()) as {
        convictionCostCovered?: { accountId: string; baseCost: string; discountedCost: string };
      };
      expect(cost, 'the answer names the PCA that paid').toBeTruthy();
      expect(covered.accountIds).toContain(cost!.accountId);
      const pca = await readPca(cost!.accountId);
      expect(BigInt(cost!.discountedCost)).toBeLessThan(BigInt(cost!.baseCost));

      await expect(page.getByTestId('layer-action-result')).toHaveAttribute('data-tone', 'success', { timeout: 60_000 });
      await expect(page.getByTestId('layer-action-result')).toContainText('Published 1 knowledge asset to Verifiable Memory');
      await expect.poll(async () => BigInt((await readPca(cost!.accountId)).remainingAllowance) < allowances.get(cost!.accountId)!, {
        message: 'the publish was drawn from the PCA', timeout: 30_000,
      }).toBe(true);

      // Last, so that a failure here says that only the notice of the discount is missing.
      await test.step('the publish box says which discount was applied', async () => {
        await expect(page.getByTestId('pca-discount-badge')).toContainText(
          `Discount applied — −${bpsToPercent(pca.discountBps)}% via PCA #${pca.accountId}`, { timeout: 10_000 },
        );
      });
    } finally {
      await covered.restore();
    }
  });
});
