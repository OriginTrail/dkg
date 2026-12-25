import { test, expect } from '../fixtures/base.js';
import { answerToJoiningNode, askToJoin, createInviteOnlyGraph, isAllowed, pendingRequestNames } from '../helpers/join-requests.js';

/** A real entry in the bell: node 2 asks to join two graphs of this node, and is answered from there. */
test('join requests in the bell: Approve lets the agent in, Deny asks first and then turns it down', async ({ shell, header }) => {
  // More than the waits below add up to, so a slow run fails at the step it stopped at.
  test.setTimeout(540_000);
  const stamp = Date.now();
  const wanted = await createInviteOnlyGraph(`Bell approve ${stamp}`);
  const unwanted = await createInviteOnlyGraph(`Bell deny ${stamp}`);
  const agent = await askToJoin(wanted, `Approved joiner ${stamp}`);
  const denied = await askToJoin(unwanted, `Denied joiner ${stamp}`);

  await shell.goto();
  await expect(header.notifBadge).toBeVisible({ timeout: 30_000 });
  await header.openNotifications();
  const requests = header.notifDropdown.locator('.v10-notif-row-join');
  const toApprove = requests.filter({ hasText: agent.name });
  const toDeny = requests.filter({ hasText: denied.name });
  await expect(toApprove.locator('.v10-notif-cg-link')).toContainText(wanted.name, { timeout: 30_000 });
  await expect(toDeny.locator('.v10-notif-cg-link')).toContainText(unwanted.name, { timeout: 30_000 });

  await toApprove.getByRole('button', { name: `Approve join request from ${agent.name} for ${wanted.name}` }).click();
  await expect(toApprove).toHaveCount(0, { timeout: 30_000 });
  await expect.poll(() => isAllowed(wanted.id, agent.address), { message: 'node 1 lists the new member', timeout: 15_000 }).toBe(true);

  // Deny takes a second press; the first one, and Cancel, decide nothing.
  const deny = toDeny.getByRole('button', { name: `Deny join request from ${denied.name} for ${unwanted.name}`, exact: true });
  const confirm = toDeny.getByRole('group', { name: 'Confirm deny' });
  await deny.click();
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirm).toHaveCount(0);
  expect(await pendingRequestNames(unwanted.id), 'the request still waits').toContain(denied.name);
  await deny.click();
  await confirm.getByRole('button', { name: /^Confirm deny join request/ }).click();
  await expect(toDeny).toHaveCount(0, { timeout: 30_000 });
  await expect.poll(() => pendingRequestNames(unwanted.id), { message: 'requests waiting on node 1', timeout: 15_000 }).not.toContain(denied.name);
  expect(await isAllowed(unwanted.id, denied.address), 'a denied agent is not on the list').toBe(false);

  await expect.poll(async () => [await answerToJoiningNode(wanted.id), await answerToJoiningNode(unwanted.id)], {
    message: 'what node 2 was told about the two requests', timeout: 60_000,
  }).toEqual(['join_approved', 'join_rejected']);
});
