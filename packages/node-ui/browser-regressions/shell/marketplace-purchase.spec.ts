import { test, expect } from '@playwright/test';
import { createFixtureNode } from '../../src/ui/marketplace/api/fixture-node.js';
import { FIXTURE_IDS } from '../../src/ui/marketplace/api/fixtures.js';
import { changesSentTo, mockMarketplaceNode } from './mock-marketplace.js';

/**
 * Buying on the marketplace, in a real browser and to the end: a first subscription with its
 * confirmation and access key, and a top-up of a budget that is used up. The node's answers are
 * the marketplace's samples, so what's checked is what the page asks, sends and then shows.
 */

const SUBSCRIPTIONS = '/api/marketplace/subscriptions';

test('a node that never subscribed picks a service, confirms what it costs and gets its key', async ({ page }) => {
  const node = createFixtureNode('none');
  await mockMarketplaceNode(page, node);
  await page.goto('/ui/marketplace/plans');

  // The service, the epoch, the budget and who pays: the buyer has to choose the epoch.
  const toConfirmation = page.getByTestId('mkt-compose-continue');
  await page.getByTestId(`mkt-pick-${FIXTURE_IDS.qwen14b}`).check();
  await expect(toConfirmation).toBeDisabled();
  await page.getByTestId('mkt-epoch-current').click();
  await page.getByTestId(`mkt-value-${FIXTURE_IDS.qwen14b}`).fill('2');
  await page.getByTestId('mkt-source-7').click();
  await expect(page.getByTestId('mkt-fund-flow')).toContainText('Costs 1.8 TRAC from account 7 for epoch 664: 2 TRAC of service, 10% off');

  // Backing out of the confirmation buys nothing.
  const confirmation = page.getByTestId('mkt-confirm-gate');
  await toConfirmation.click();
  await expect(confirmation).toContainText('2 TRAC of service for 1.8 TRAC');
  await page.getByTestId('mkt-gate-cancel').click();
  await expect(confirmation).toHaveCount(0);
  expect(changesSentTo(node), 'nothing is bought before the confirmation').toEqual([]);

  await toConfirmation.click();
  await page.getByTestId('mkt-gate-confirm').click();
  await expect(page.getByTestId('mkt-funded')).toContainText('Epoch 664 is funded with 2 TRAC');

  // The key is shown once, with the address to use it at.
  await page.getByTestId('mkt-mint').click();
  const key = page.getByTestId('mkt-key-plaintext');
  await expect(key).toContainText(`${new URL(page.url()).origin}/api/marketplace/v1`);
  const secret = /dkgmk_[0-9a-f]+/.exec(await key.innerText())?.[0] ?? '';
  expect(secret, 'the new key is on the page').not.toBe('');
  await page.getByTestId('mkt-key-done').click();
  await expect(key).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText(secret);

  // One purchase, one plan and one key, on the terms that were confirmed.
  expect(changesSentTo(node)).toEqual([
    `POST ${SUBSCRIPTIONS}`, 'POST /api/marketplace/plan/changes', 'POST /api/marketplace/keys',
  ]);
  expect(node.writes.find((w) => w.path === SUBSCRIPTIONS)?.body).toMatchObject({
    epoch: FIXTURE_IDS.epoch,
    source: { kind: 'account', accountId: '7' },
    services: [{ serviceId: FIXTURE_IDS.qwen14b, value: '2000000000000000000' }],
  });
});

test('a used-up budget is topped up by the amount entered, once, and can be used again', async ({ page }) => {
  const node = createFixtureNode('active');
  await mockMarketplaceNode(page, node);
  await page.goto('/ui/marketplace/plans');

  const budget = page.getByTestId(`mkt-meter-${FIXTURE_IDS.llama8b}`);
  await expect(budget).toHaveAttribute('data-state', 'ceiling');
  await expect(budget).toContainText('left of 0.5 TRAC');
  await page.getByTestId(`mkt-topup-${FIXTURE_IDS.llama8b}`).click();

  // More than the wallet holds is refused before anything is sent.
  const amount = page.getByTestId('mkt-topup-amount');
  const confirm = page.getByTestId('mkt-topup-confirm');
  await amount.fill('50');
  await expect(page.getByTestId('mkt-topup')).toContainText('The buyer wallet does not hold enough TRAC');
  await expect(confirm).toBeDisabled();

  await amount.fill('0.5');
  await expect(page.getByTestId('mkt-topup')).toContainText('Costs 0.5 TRAC from the buyer wallet for epoch 664');
  expect(changesSentTo(node), 'nothing is sent before the confirmation').toEqual([]);
  await confirm.click();
  const sent = page.getByTestId('mkt-topup-sent');
  await expect(sent).toContainText('llama-3.1-8b-instruct topped up');
  await sent.getByRole('button').click();

  // The page shows the bigger budget, and still does when it's loaded again.
  for (const when of ['after the top-up', 'after a reload']) {
    await expect(budget, when).toContainText('left of 1 TRAC');
    await expect(budget, when).toHaveAttribute('data-state', 'active');
    if (when === 'after the top-up') await page.reload();
  }
  const topUps = node.writes.filter((w) => w.path.endsWith('/top-up'));
  expect(topUps, 'one top-up is sent').toHaveLength(1);
  expect(topUps[0]!.body).toMatchObject({ services: [{ serviceId: FIXTURE_IDS.llama8b, value: '500000000000000000' }] });
  expect(changesSentTo(node)).toHaveLength(1);
});
