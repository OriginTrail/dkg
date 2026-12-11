import { test, expect, type Locator, type Page } from '@playwright/test';
import { createFixtureNode, fixtureNodeFetch } from '../../src/ui/marketplace/api/fixture-node.js';
import { mockQuietNode } from './mock-node.js';

/**
 * A row's buttons sit beside its text, and under it when there's no room: in a narrow
 * centre panel (`data-narrow`, from a ResizeObserver), whether the screen or the side
 * panels make it narrow, and on a narrow screen with no centre panel (a media query).
 * A confirmation takes the row's width at any size. All of it is CSS, so it's measured
 * here in a real browser, on the marketplace's sample services.
 */

const CASES = [
  { name: 'a narrow screen', viewport: { width: 520, height: 900 }, panels: false, under: true },
  { name: 'a narrow centre panel on a desktop', viewport: { width: 1100, height: 900 }, panels: true, under: true },
  { name: 'a wide centre panel', viewport: { width: 1500, height: 900 }, panels: false, under: false },
] as const;

/** Long enough to wrap, so a row can't fit by luck. */
const LONG_NAME = 'Interactions between every approved compound and its known targets, with sources';

async function openServices(page: Page, { viewport, panels }: { viewport: { width: number; height: number }; panels: boolean }) {
  await mockQuietNode(page);
  const answer = fixtureNodeFetch(createFixtureNode('active', { extras: true }));
  // Added last, so it answers the marketplace's calls before the quiet node does.
  await page.route((url) => url.pathname.startsWith('/api/marketplace'), async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const res = await answer(`${url.pathname}${url.search}`, { method: request.method(), headers: request.headers(), body: request.postData() ?? undefined });
    const body = (await res.text()).replaceAll('Interactions by compound', LONG_NAME);
    await route.fulfill({ status: res.status, contentType: 'application/json', body });
  });
  // The mock's `**/api/**` would also answer the UI's own modules under marketplace/api/.
  await page.route((url) => url.pathname.startsWith('/ui/'), (route) => route.continue());
  await page.setViewportSize(viewport);
  await page.addInitScript((open) => {
    localStorage.setItem('dkg-layout', JSON.stringify({ leftCollapsed: !open, rightCollapsed: !open }));
  }, panels);
  await page.goto('/ui/marketplace/operate?marketplace');
  await expect(page.getByTestId('mkt-services')).toBeVisible();
}

const box = async (el: Locator) => (await el.boundingBox())!;

async function expectInside(el: Locator, card: Locator) {
  const [inner, outer] = [await box(el), await box(card)];
  expect(inner.x).toBeGreaterThanOrEqual(outer.x);
  expect(inner.x + inner.width).toBeLessThanOrEqual(outer.x + outer.width);
}

for (const c of CASES) {
  test.describe(c.name, () => {
    test.beforeEach(async ({ page }) => {
      await openServices(page, c);
      const centre = page.locator('.v10-center-content');
      if (c.under) await expect(centre).toHaveAttribute('data-narrow', '');
      else await expect(centre).not.toHaveAttribute('data-narrow', '');
    });

    test(`row buttons are ${c.under ? 'under' : 'beside'} the text`, async ({ page }) => {
      const card = page.getByTestId('mkt-services');
      const rows = card.locator('.ds-item').filter({ has: page.locator('.ds-item-actions') });
      expect(await rows.count()).toBeGreaterThan(1);
      for (const row of await rows.all()) {
        const [text, actions] = [await box(row.locator('.ds-item-main')), await box(row.locator('.ds-item-actions'))];
        if (c.under) expect(actions.y).toBeGreaterThanOrEqual(text.y + text.height);
        else expect(actions.x).toBeGreaterThanOrEqual(text.x + text.width);
        for (const button of await row.locator('.ds-item-actions button').all()) await expectInside(button, card);
      }
    });

    for (const action of ['pause', 'withdraw'] as const) {
      test(`the ${action} confirmation is readable and its buttons work`, async ({ page }) => {
        const card = page.getByTestId('mkt-services');
        const start = card.locator(`[data-testid^="mkt-svc-${action}-"]`).first();
        const id = await start.getAttribute('data-testid');
        const row = card.locator('.ds-item').filter({ has: page.getByTestId(id!) });
        const text = row.locator('.ds-item-main');
        await start.click();

        const confirm = page.getByTestId(`${id}-confirm`);
        const opened = card.locator('.ds-item').filter({ has: confirm });
        await expect(confirm).toBeVisible();
        await expectInside(confirm, card);
        const [message, main] = [await box(confirm), await box(opened.locator('.ds-item-main'))];
        expect(message.y).toBeGreaterThanOrEqual(main.y + main.height);
        // The row's width, not a column squeezed beside the text.
        expect(message.width).toBeGreaterThanOrEqual(main.width - 1);
        const words = confirm.locator('p');
        expect(await words.evaluate((p) => p.scrollWidth <= p.clientWidth)).toBe(true);
        await expectInside(words, confirm);
        for (const button of await confirm.getByRole('button').all()) {
          await expectInside(button, confirm);
          // A trial click checks that nothing covers it.
          await button.click({ trial: true });
        }
        await confirm.getByRole('button', { name: 'Cancel' }).click();
        await expect(confirm).toHaveCount(0);
        await expect(text.first()).toBeVisible();
      });
    }
  });
}

// In the app a narrow screen also makes the centre panel narrow, so only a page without
// one, such as the reference page, shows whether the media query works by itself.
for (const [width, under] of [[520, true], [1200, false]] as const) {
  test(`without a centre panel, row buttons are ${under ? 'under' : 'beside'} the text at ${width}px`, async ({ page }) => {
    await mockQuietNode(page);
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/ui/design-system.html');
    const row = page.locator('.ds-item').filter({ has: page.locator('.ds-item-actions') }).first();
    await expect(row).toBeVisible();
    await expect(page.locator('.v10-center-content')).toHaveCount(0);
    const [text, actions] = [await box(row.locator('.ds-item-main')), await box(row.locator('.ds-item-actions'))];
    if (under) expect(actions.y).toBeGreaterThanOrEqual(text.y + text.height);
    else expect(actions.x).toBeGreaterThanOrEqual(text.x + text.width);
  });
}
