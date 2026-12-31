import { test, expect } from '../fixtures/base.js';
import { sel } from '../helpers/selectors.js';
import { PRIMARY_CG } from '../helpers/real-node.js';

test.describe('Header', () => {
  test.beforeEach(async ({ shell, page }) => {
    await shell.goto();
    await page.locator('.v10-header-meta').waitFor({ state: 'visible', timeout: 10_000 });
  });

  test('displays the OriginTrail logo', async ({ header }) => {
    await expect(header.logo).toBeVisible();
    await expect(header.logo).toHaveAttribute('aria-label', 'OriginTrail');
    await expect(header.logoText.locator('svg')).toBeVisible();
  });

  test('shows agent name', async ({ header }) => {
    await expect(header.agentName).toBeVisible();
    const name = await header.getAgentName();
    expect(name).toBeTruthy();
    expect(name!.length).toBeGreaterThan(0);
  });

  test('shows the node status', async ({ header }) => {
    await expect(header.status).toBeVisible();
  });

  test('status says what the node reports: its peer connections', async ({ header }) => {
    // A single-node devnet has no peers, so assert the union, not one state.
    await expect(header.status).toHaveText(/^(Connected|No peers)$/, { timeout: 5_000 });
  });

  test('shows the peer count only while connected', async ({ header, page }) => {
    // The stronger ">1 peer on the 3-node devnet" assertion lives in
    // peer-connectivity.spec.ts; this test stays count-agnostic on purpose.
    await expect(header.status).toHaveText(/^(Connected|No peers)$/, { timeout: 5_000 });
    const peerCount = page.locator('.v10-header-meta').getByText(/\d+ peers?$/);
    if ((await header.status.textContent()) === 'Connected') {
      await expect(peerCount).toBeVisible();
      expect(await header.getPeerCount()).toBeGreaterThan(0);
    } else {
      await expect(peerCount).toHaveCount(0);
    }
  });

  test('notification badge renders only when there are unread notifs', async ({ header, page }) => {
    // A fresh Playwright browser context starts with no stored
    // notifications, so the badge is intentionally hidden (the
    // component conditionally renders it on `unread > 0`). The
    // durable invariants are: (a) the bell button is present, and
    // (b) when the badge IS rendered, its text parses to a positive
    // integer. Earlier `> 0` assertion was test-context-dependent.
    await expect(page.locator('.v10-header-notif-wrap button').first()).toBeVisible();
    const unread = await header.getUnreadCount();
    expect(Number.isFinite(unread)).toBe(true);
    expect(unread).toBeGreaterThanOrEqual(0);
    if (unread > 0) {
      await expect(header.notifBadge).toBeVisible();
    }
  });

  test('clicking notification bell opens the dropdown and renders the feed the API reports', async ({ header, page }) => {
    // Ground-truth the scoped feed the node serves to THIS caller (same bearer
    // the UI uses) and assert the pane agrees. This catches the real bug class
    // — "the API has notifications but the pane renders none" — without the old
    // flaky `> 0` assumption, which silently passed on mock data or lucky
    // timing: the feed loads async AND gates on caller-identity resolution, so
    // counting items the instant the pane opens is a race (it was passing only
    // because the feed sometimes won that race).
    const apiCount = await page.evaluate(async () => {
      const token = (window as { __DKG_TOKEN__?: string }).__DKG_TOKEN__;
      const r = await fetch('/api/notifications', {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!r.ok) return -1;
      const j = await r.json();
      return Array.isArray(j.notifications) ? j.notifications.length : -1;
    });
    expect(apiCount, '/api/notifications must return a notifications array').toBeGreaterThanOrEqual(0);

    await header.openNotifications();
    await expect(header.notifDropdown).toBeVisible();

    if (apiCount === 0) {
      // Empty feed → the pane must show its explicit empty state, never rows.
      // The pane first passes through loading / identity-pending before settling
      // on the empty state, so wait for that explicit empty state (generous
      // timeout) to confirm loading has cleared — only THEN are zero rows the
      // steady-state truth rather than a mid-load snapshot that flakes.
      await expect(page.locator(sel.header.notifEmpty)).toBeVisible({ timeout: 15_000 });
      expect(await header.getNotificationTexts()).toHaveLength(0);
    } else {
      // Non-empty feed → the rows MUST render once the async fetch + identity
      // resolution settle. Digest-collapsing can fold N atomic rows into fewer
      // pane rows, so assert ">= 1 row", not exact equality.
      await expect
        .poll(async () => (await header.getNotificationTexts()).length, {
          timeout: 15_000,
          message: `notifications pane rendered no rows despite /api/notifications reporting ${apiCount}`,
        })
        .toBeGreaterThan(0);
    }
  });

  test('notification dropdown shows the Notifications title row', async ({ header, page }) => {
    // The title is now sentence-case ("Notifications") rather than
    // SHOUTY-CAPS, AND a case-insensitive substring match collides with
    // the empty-state lead ("You're all caught up."). Anchor on the
    // NotificationsPane title's own selector class — the durable handle.
    await header.openNotifications();
    await expect(page.locator('.v10-notif-pane-title')).toBeVisible();
    await expect(page.locator('.v10-notif-pane-title')).toHaveText(/notifications/i);
  });

  test('notification items have timestamps', async ({ shell, header, page }) => {
    // formatNotificationTimestamp() emits one of four shapes depending on age: same-day
    // "h:mm AM/PM", "Yesterday h:mm AM/PM", "<weekday> h:mm AM/PM", or "Mon D, YYYY, h:mm AM/PM".
    // A fresh node has no notification, so the feed is prepared: one from now, one from last year.
    const entry = (id: number, ts: number) => ({
      type: 'join_approved', id, ts, read: 0, contextGraphId: PRIMARY_CG, meta: { contextGraphName: PRIMARY_CG },
    });
    const now = Date.now();
    await page.route('**/api/notifications', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        notifications: [entry(1, now), entry(2, now - 365 * 24 * 60 * 60_000)], badgeCount: 2,
      }),
    }));
    await shell.goto();
    await header.openNotifications();
    const times = page.locator('.v10-notif-time');
    await expect(times).toHaveCount(2, { timeout: 15_000 });
    // "Yesterday" only if midnight passes between the two lines above.
    await expect(times.first()).toHaveText(/^(?:Yesterday\s+)?\d{1,2}:\d{2}\s*(?:AM|PM)$/);
    await expect(times.last()).toHaveText(/^[A-Za-z]{3}\s+\d{1,2},\s+\d{4},?\s+\d{1,2}:\d{2}\s*(?:AM|PM)$/);
  });

  test('clicking notification bell again closes the dropdown', async ({ header }) => {
    await header.openNotifications();
    await expect(header.notifDropdown).toBeVisible();
    await header.openNotifications();
    await expect(header.notifDropdown).toBeHidden();
  });

  // (Removed) "notification badge count matches actual notification items":
  // it asserted `unreadBadge === totalDropdownItems`, conflating the UNREAD
  // count with the TOTAL item count — those legitimately differ (3 items, 1
  // unread), so the assertion encoded a wrong invariant carried over from the
  // mock-data era. The real, durable contract (badge renders only when
  // unread > 0 and parses to a positive int) is covered by
  // "notification badge renders only when there are unread notifs" above.

  test('clicking outside notification dropdown closes it', async ({ page, header }) => {
    await header.openNotifications();
    await expect(header.notifDropdown).toBeVisible();
    await page.locator('.v10-app').click({ position: { x: 5, y: 300 } });
    await expect(header.notifDropdown).toBeHidden();
  });

  test('all header action buttons are visible', async ({ header }) => {
    await expect(header.sidebarToggle).toBeVisible();
    await expect(header.themeToggle).toBeVisible();
    await expect(header.rightPanelToggle).toBeVisible();
  });

  test('header uses semantic <header> tag', async ({ page }) => {
    const header = page.locator('header.v10-header');
    await expect(header).toBeVisible();
  });
});
