import { test, expect } from '../fixtures/base.js';

/**
 * Keeping local data for a shorter time deletes what is older, so Settings asks first. The
 * setting is answered here, starting at 180 days, and what the page saves is caught: nothing is
 * deleted on the devnet's node.
 */
test('a shorter retention is saved only after Prune & Save, once, and Cancel saves nothing', async ({ shell, leftPanel, settingsPage, page }) => {
  let retentionDays = 180;
  const saved: unknown[] = [];
  await page.route('**/api/settings/retention', async (route) => {
    const request = route.request();
    if (request.method() !== 'GET') {
      saved.push(request.postDataJSON());
      retentionDays = request.postDataJSON().retentionDays;
    }
    await route.fulfill({ json: { ok: true, retentionDays } });
  });
  const settingRead = page.waitForResponse('**/api/settings/retention');
  await shell.goto();
  await leftPanel.openSettings();
  await settingsPage.waitForLoaded();
  await settingRead;
  const { retentionSelect, retentionConfirm } = settingsPage;
  await expect(retentionSelect).toHaveValue('180');

  await retentionSelect.selectOption('30');
  await expect(retentionConfirm).toContainText('Reduce retention to 30 days?');
  await expect(retentionConfirm).toContainText('older than 30 days will be permanently deleted');
  await retentionConfirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(retentionConfirm).toHaveCount(0);
  await expect(retentionSelect).toHaveValue('180');
  expect(saved, 'neither the choice nor Cancel saves anything').toEqual([]);

  await retentionSelect.selectOption('30');
  await retentionConfirm.getByRole('button', { name: 'Prune & Save' }).click();
  await expect(page.locator('.settings-saved')).toHaveText('Saved');
  await expect(retentionConfirm).toHaveCount(0);
  await expect(retentionSelect).toHaveValue('30');
  expect(saved, 'the chosen window is saved once').toEqual([{ retentionDays: 30 }]);
});
