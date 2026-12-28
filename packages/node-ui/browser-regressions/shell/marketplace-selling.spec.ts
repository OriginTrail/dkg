import { test, expect } from '@playwright/test';
import { createFixtureNode } from '../../src/ui/marketplace/api/fixture-node.js';
import { changesSentTo, mockMarketplaceNode } from './mock-marketplace.js';

/**
 * A core node starts selling: the checklist, the six steps that add its first service, what is
 * sent to the node, and the service on offer once the node has restarted. The node's answers are
 * the marketplace's samples.
 */

const MODEL = 'qwen2.5-32b-instruct';
/** Made up for this test; nothing answers to it. */
const BACKEND_KEY = 'sk-test-only';

test('a node that sells nothing yet adds its first service and sells it after a restart', async ({ page }) => {
  const node = createFixtureNode('starting');
  await mockMarketplaceNode(page, node);
  await page.goto('/ui/marketplace/operate');

  const view = page.getByTestId('mkt-operate');
  const next = page.getByTestId('mkt-add-next');
  await expect(view).toHaveAttribute('data-state', 'not-selling');
  await expect(page.getByTestId('mkt-start-service')).not.toHaveAttribute('data-state', 'done');
  await page.getByTestId('mkt-start-add').click();

  // Connect to the model.
  await expect(next).toBeDisabled();
  await page.getByTestId('mkt-add-url').fill('http://gpu-3.local:8000/v1');
  await page.getByTestId('mkt-add-backendmodel').fill(MODEL);
  await page.getByTestId('mkt-add-urn').fill(`urn:dkg:model:${MODEL}`);
  await page.getByTestId('mkt-add-key').fill(BACKEND_KEY);
  await next.click();
  // Test it: there's no going on before it has answered.
  await expect(next).toBeDisabled();
  await page.getByTestId('mkt-add-test-run').click();
  await expect(page.getByTestId('mkt-add-test-result')).toHaveAttribute('data-ok', 'true');
  await next.click();
  // Describe it, price it, look at it as a buyer will.
  await page.getByTestId('mkt-add-prov-upstream-claimed').getByRole('radio').check();
  await next.click();
  await page.getByTestId('mkt-add-price-input').fill('0.5');
  await next.click();
  await expect(page.getByTestId('mkt-add-service')).toContainText(MODEL);
  await expect(page.getByTestId('mkt-add-service')).toContainText('0.5 µTRAC/tok');
  await next.click();
  await expect(page.getByTestId('mkt-add-list')).toContainText(`List ${MODEL} from epoch 665`);
  expect(changesSentTo(node), 'before the last step only the test call is made').toEqual([
    'POST /api/marketplace/seller/offerings/test',
  ]);
  await page.getByTestId('mkt-add-list-cta').click();

  // It's saved, and the page says that it takes a restart.
  await expect(page.getByTestId('mkt-restart-needed')).toBeVisible();
  await expect(page.getByTestId('mkt-start-service')).toHaveAttribute('data-state', 'done');
  await expect(view).toHaveAttribute('data-state', 'not-selling');
  expect(changesSentTo(node)).toEqual([
    'POST /api/marketplace/seller/offerings/test', 'POST /api/marketplace/seller/offerings',
  ]);
  expect(node.writes.at(-1)!.body).toMatchObject({
    fromEpoch: 665,
    setup: { kind: 'model', config: { model: `urn:dkg:model:${MODEL}`, pricePerUnit: '500000000000', provenance: 'upstream-claimed' } },
  });

  node.restart();
  await page.reload();
  await expect(view).toHaveAttribute('data-state', 'active');
  await expect(page.getByTestId('mkt-services')).toContainText(MODEL);
  await expect(page.getByTestId('mkt-restart-needed')).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText(BACKEND_KEY);
});
