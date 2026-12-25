import { test, expect } from '../fixtures/base.js';
import { devnetApiFetch } from '../helpers/devnet.js';
import { sel } from '../helpers/selectors.js';

test.describe('Create Context Graph Modal (rc.12)', () => {
  test.beforeEach(async ({ shell, leftPanel, createProjectModal }) => {
    await shell.goto();
    await leftPanel.clickNewProject();
    await expect(createProjectModal.overlay).toBeVisible();
    // The real node resolves its agent identity from /api/agent/identity, so
    // the submit button must leave the loading/unavailable state on its own.
    await expect(createProjectModal.submitBtn).not.toHaveText(/Loading agent|Agent unavailable/, { timeout: 15_000 });
  });

  test('modal title is "Create new Context Graph"', async ({ createProjectModal }) => {
    await expect(createProjectModal.title).toHaveText('Create new context graph');
  });

  test('name input is visible and accepts text', async ({ createProjectModal }) => {
    await expect(createProjectModal.nameInput).toBeVisible();
    await createProjectModal.nameInput.fill('Test');
    expect(await createProjectModal.getNameValue()).toBe('Test');
  });

  test('submit disabled when name is empty', async ({ createProjectModal }) => {
    expect(await createProjectModal.isSubmitDisabled()).toBe(true);
  });

  test('submit enabled after entering a name', async ({ createProjectModal }) => {
    await createProjectModal.fill('Test Knowledge Graph');
    expect(await createProjectModal.isSubmitDisabled()).toBe(false);
  });

  test('whitespace-only name keeps submit disabled', async ({ createProjectModal }) => {
    await createProjectModal.fill('   ');
    expect(await createProjectModal.isSubmitDisabled()).toBe(true);
  });

  test('name and description inputs accept text', async ({ createProjectModal }) => {
    await createProjectModal.fill('My Knowledge Graph', 'Track structured project memory');
    expect(await createProjectModal.getNameValue()).toBe('My Knowledge Graph');
    expect(await createProjectModal.descriptionInput.inputValue()).toBe('Track structured project memory');
  });

  test('Cancel button closes the modal', async ({ createProjectModal }) => {
    await createProjectModal.cancel();
    expect(await createProjectModal.isOpen()).toBe(false);
  });

  test('clicking overlay closes the modal', async ({ createProjectModal }) => {
    await createProjectModal.closeViaOverlay();
    expect(await createProjectModal.isOpen()).toBe(false);
  });

  test('Sharing radios are enabled', async ({ page }) => {
    const group = page.locator('.v10-form-group').filter({ hasText: 'Sharing' });
    const radios = group.locator('input[type="radio"]');
    const count = await radios.count();
    expect(count).toBeGreaterThan(0);
    for (let i = 0; i < count; i++) {
      expect(await radios.nth(i).isDisabled()).toBe(false);
    }
  });

  test('Contribution radios are enabled', async ({ page }) => {
    const group = page.locator('.v10-form-group').filter({ hasText: 'Contribution' });
    const radios = group.locator('input[type="radio"]');
    const count = await radios.count();
    expect(count).toBeGreaterThan(0);
    for (let i = 0; i < count; i++) {
      expect(await radios.nth(i).isDisabled()).toBe(false);
    }
  });

  test('submit button text is "Create Context Graph"', async ({ createProjectModal }) => {
    await createProjectModal.fill('My Graph');
    const text = await createProjectModal.getSubmitText();
    expect(text?.trim()).toBe('Create context graph');
  });

  test('modal subtitle describes Context Graph purpose', async ({ page }) => {
    const subtitle = page.locator('.v10-modal-subtitle');
    await expect(subtitle).toBeVisible();
    expect(await subtitle.textContent()).toContain('structured memory');
  });

  test('Ontology upload option is disabled with coming soon label', async ({ page }) => {
    const group = page.locator('.v10-form-group').filter({ hasText: 'Ontology' });
    await expect(group).toBeVisible();
    await expect(group.getByText('coming soon')).toBeVisible();
  });

  test('Advanced settings toggle shows/hides content', async ({ createProjectModal }) => {
    expect(await createProjectModal.isAdvancedVisible()).toBe(false);
    await createProjectModal.toggleAdvanced();
    expect(await createProjectModal.isAdvancedVisible()).toBe(true);
    await createProjectModal.toggleAdvanced();
    expect(await createProjectModal.isAdvancedVisible()).toBe(false);
  });

  test('Advanced settings contains Consensus quorum dropdown (disabled)', async ({ createProjectModal, page }) => {
    await createProjectModal.toggleAdvanced();
    const quorum = page.locator('.v10-form-advanced-body .v10-form-group').filter({ hasText: 'Consensus quorum' });
    await expect(quorum).toBeVisible();
    expect(await quorum.locator('select').isDisabled()).toBe(true);
  });

  test('modal opened from left panel "+ New Context Graph" button', async ({ leftPanel, createProjectModal }) => {
    await createProjectModal.cancel();
    await leftPanel.clickNewProject();
    expect(await createProjectModal.isOpen()).toBe(true);
  });

  // The graph is made on the real node, with the access that was picked, and opened. The dialog's
  // last step, connecting a workspace, isn't covered here.
  for (const { sharing, pick, listed } of [
    { sharing: 'invite-only', pick: null, listed: 'private' },
    { sharing: 'open', pick: /^Open/, listed: 'public' },
  ]) {
    test(`submitting creates ${sharing === 'open' ? 'an open' : 'an invite-only'} graph and opens it`, async ({ createProjectModal, leftPanel, page }) => {
      const name = `UI ${sharing} ${Date.now()}`;
      // The dialog goes on without the starter ontology when installing it fails, and logs why.
      const problems: string[] = [];
      page.on('console', (message) => {
        if (message.text().startsWith('[CreateProjectModal] ontology')) problems.push(message.text());
      });

      const choices = page.locator('.v10-form-group').filter({ hasText: 'Sharing' });
      await expect(choices.getByRole('radio', { name: /^Invite-only/ }), 'a new graph is invite-only unless told otherwise').toBeChecked();
      if (pick) await choices.getByRole('radio', { name: pick }).check();
      await createProjectModal.fill(name, 'Made by a browser test');
      await createProjectModal.submit();

      // An error in the dialog is what a failed creation shows, so it's named with the open tab.
      await expect.poll(async () => [
        ...await createProjectModal.errorMsg.allInnerTexts(), ...await page.locator(sel.center.activeTab).allInnerTexts(),
      ].join(' '), { message: 'the new graph is open', timeout: 60_000 }).toContain(name);
      await expect.poll(() => leftPanel.getProjectNames(), { message: 'the sidebar lists the graph', timeout: 15_000 }).toContain(name);
      const res = await devnetApiFetch('/api/context-graph/list');
      const { contextGraphs } = (await res.json()) as { contextGraphs: Array<{ id: string; name: string; accessPolicy?: string }> };
      const created = contextGraphs.filter((g) => g.name === name);
      expect(created.map((g) => g.accessPolicy), 'the node has it once, with that access').toEqual([listed]);

      expect(problems, 'the starter ontology was installed').toEqual([]);
      const query = new URLSearchParams({ contextGraphId: created[0]!.id, subGraphName: 'meta' });
      const ontology = await devnetApiFetch(`/api/knowledge-assets/project-ontology?${query}`);
      const answer = await ontology.text();
      expect(ontology.status, `the node has the graph's ontology; it answered ${answer}`).toBe(200);
      expect(JSON.parse(answer), 'it is shared, so that members get it').toMatchObject({ name: 'project-ontology', memoryLayer: 'SWM' });
    });
  }
});
