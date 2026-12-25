import { test, expect } from '../fixtures/rich.js';
import { answerToJoiningNode, askToJoin, createInviteOnlyGraph, isAllowed, pendingRequestNames } from '../helpers/join-requests.js';
import { PRIMARY_CG } from '../helpers/real-node.js';
import { truncateAddress } from '../../src/ui/lib/format.js';

test.describe('Context Graph invites — share modal', () => {
  test.beforeEach(async ({ shell, leftPanel, projectLayer }) => {
    await shell.goto();
    await leftPanel.expandProject(PRIMARY_CG);
    await projectLayer.clickShare();
  });

  test('share modal shows invite code section', async ({ shareProjectModal }) => {
    expect(await shareProjectModal.hasInviteSection()).toBe(true);
  });

  test('share modal lists allowed agents section', async ({ shareProjectModal }) => {
    expect(await shareProjectModal.hasAllowedAgentsSection()).toBe(true);
  });

  test('share modal shows pending join requests section', async ({ shareProjectModal }) => {
    await shareProjectModal.openJoinRequestsTab();
    expect(await shareProjectModal.hasPendingRequestsSection()).toBe(true);
  });

  test('done button closes share modal', async ({ shareProjectModal }) => {
    await shareProjectModal.close();
    expect(await shareProjectModal.isOpen()).toBe(false);
  });

  // Regression for #959: the Share modal only had backdrop-click + a footer
  // Done button — Esc did nothing and it wasn't focus-trapped. It now uses
  // the shared `useModalDismiss` hook (Esc-to-close) and has a header ×.
  test('Escape key closes share modal (#959)', async ({ shareProjectModal, page }) => {
    await expect(shareProjectModal.overlay).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(shareProjectModal.overlay).toBeHidden();
  });

  test('header × button closes share modal (#959)', async ({ shareProjectModal }) => {
    await expect(shareProjectModal.overlay).toBeVisible();
    // Scope to the modal overlay — a bare `.v10-modal-close` is global and
    // would match any other dialog/popover present on the page (Codex review).
    await shareProjectModal.overlay.locator('.v10-modal-close').click();
    await expect(shareProjectModal.overlay).toBeHidden();
  });
});

test.describe('Context Graph invites — overview panel', () => {
  test('overview shows pending join requests card', async ({ shell, leftPanel, page }) => {
    await shell.goto();
    await leftPanel.expandProject(PRIMARY_CG);
    const joinSection = page.locator('[data-section="join-requests"]');
    await expect(joinSection.locator('.v10-po-section-title')).toHaveText('Pending join requests');
    await expect(joinSection.getByText(/No pending join requests/i)).toBeVisible();
  });

  test('participant agents section lists curator and allowlisted agents', async ({ shell, leftPanel, page }) => {
    await shell.goto();
    await leftPanel.expandProject(PRIMARY_CG);
    await expect(page.locator('.v10-po-section-title').filter({ hasText: 'Participant agents' })).toBeVisible();
    await expect(page.getByText(/Curator|\(curator\)/)).toBeVisible({ timeout: 15_000 });
  });
});

test.describe('Context Graph invites — a member joins and leaves', () => {
  test('a request from another node is approved in the share dialog, and the member removed again', async ({ shell, leftPanel, projectLayer, shareProjectModal, page }) => {
    // More than the waits below add up to, so a slow run fails at the step it stopped at.
    test.setTimeout(360_000);
    const stamp = Date.now();
    const graph = await createInviteOnlyGraph(`Invites ${stamp}`);
    const agent = await askToJoin(graph, `Joiner ${stamp}`);
    expect(await isAllowed(graph.id, agent.address), 'asking alone lets nobody in').toBe(false);

    const dialog = shareProjectModal.overlay;
    const members = dialog.locator('.v10-share-peer');
    // A known agent is listed by name and short address, any other by its whole address.
    const member = members.filter({ hasText: agent.address })
      .or(members.filter({ hasText: truncateAddress(agent.address) }));

    await shell.goto();
    await leftPanel.expandProject(graph.name);
    // The request also waits on the project page, behind the dialog.
    const onProjectPage = page.locator('[data-section="join-requests"] .v10-po-join-item').filter({ hasText: agent.name });
    await expect(onProjectPage).toHaveCount(1);
    await projectLayer.clickShare();
    // The invite code is what the other node needs: the graph and the node to ask.
    await expect(dialog.locator('.v10-share-code-text')).toHaveText(new RegExp(`^\\s*${graph.id}\\s+12D3Koo\\w+\\s*$`));
    await expect(members).toHaveCount(1);
    await expect(member).toHaveCount(0);

    await shareProjectModal.openJoinRequestsTab();
    const request = dialog.locator('.v10-share-request').filter({ hasText: agent.name });
    await expect(request).toContainText(agent.address, { ignoreCase: true });
    await request.getByRole('button', { name: 'Approve' }).click();
    await expect(request).toHaveCount(0, { timeout: 30_000 });
    await expect(dialog).toContainText('No pending join requests.');
    await expect(onProjectPage, 'it leaves the project page without a reload').toHaveCount(0, { timeout: 15_000 });
    await expect(page.locator('[data-section="join-requests"]')).toContainText('No pending join requests.');
    await expect.poll(() => isAllowed(graph.id, agent.address), { message: 'node 1 lists the new member', timeout: 15_000 }).toBe(true);
    expect(await pendingRequestNames(graph.id)).not.toContain(agent.name);
    await expect.poll(() => answerToJoiningNode(graph.id), { message: 'what node 2 was told', timeout: 60_000 }).toBe('join_approved');

    // Opened again, so the list is read from the node. The dialog opens on the tab it was left on.
    await shareProjectModal.close();
    await projectLayer.clickShare();
    await dialog.getByRole('tab', { name: 'Allowlist' }).click();
    await expect(member).toHaveCount(1);
    await member.getByRole('button', { name: 'Remove agent' }).click();
    await expect(member).toHaveCount(0, { timeout: 30_000 });
    await expect(members, 'the owner stays').toHaveCount(1);
    await expect.poll(() => isAllowed(graph.id, agent.address), { message: 'node 1 took the member off its list', timeout: 15_000 }).toBe(false);
  });
});
