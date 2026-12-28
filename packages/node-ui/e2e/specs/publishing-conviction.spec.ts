/**
 * Publisher Conviction (PCA) tab — UI-driving e2e.
 *
 * Drives the real node UI against devnet node1 (auto-staked, PCA contracts deployed by
 * scripts/devnet.sh, so the 503 mount-gate does not fire here and an owner can actually
 * create and manage a PCA). The API-only `/api/pca` contract smoke stays in
 * specs/devnet-local/conviction-publishing.devnet.spec.ts.
 *
 * Invariant numbers refer to the PCA design notes, so each assertion's intent is unambiguous.
 *
 * MUTATION SAFETY: create and approve COMMIT TRAC and are owner-gated on-chain writes. They
 * change node1's chain state, so a test that needs a PCA creates its own, and the tests that
 * use one another's PCA share a serial group. Tests with such writes say `@mutating`.
 */
import { randomBytes } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../fixtures/base.js';
import { createVisibleDevnetContextGraph } from '../helpers/devnet-context-graph.js';
import { buildTestQuads, createWmAssertion } from '../helpers/devnet-publish.js';
import { fetchApiInPage } from '../helpers/page-api.js';
import type { LeftPanelPage } from '../pages/left-panel.po.js';
import type { PublishingConvictionPage } from '../pages/publishing-conviction.po.js';

const SHOT_DIR = 'test-results/pca-smoke';

const WALLET_READS = '**/api/wallets/balances';

/** An address nobody has: the chain confirms that no PCA covers it. */
const madeUpWallet = () => `0x${randomBytes(20).toString('hex')}`;

/** The answer of /api/wallets/balances for these wallets, each with the same funds. */
const walletBalances = (wallets: string[], eth: string, trac: string) => ({
  wallets, balances: wallets.map((address) => ({ address, eth, trac, symbol: 'TRAC' })), symbol: 'TRAC',
});

/**
 * A graph of its own with one shared entity. The publish box (and the discount notice in it)
 * is only drawn on a Shared Working Memory layer that has something to publish.
 */
async function createSharedGraph(purpose: string): Promise<{ name: string; entity: string }> {
  const stamp = Date.now();
  const cg = await createVisibleDevnetContextGraph(`pca-${purpose}-${stamp}`, `PCA ${purpose} ${stamp}`);
  const entity = `PCA entity ${stamp}`;
  const shared = await createWmAssertion({
    contextGraphId: cg.id,
    name: `pca-${purpose}-${stamp}`,
    quads: buildTestQuads(cg.id, stamp, entity),
    alsoShareSwm: true,
  });
  expect(shared.ok, `sharing the entity failed: ${shared.status} ${shared.body}`).toBe(true);
  return { name: cg.name, entity };
}

/** Open the graph's Shared Working Memory layer and wait for its publish box. */
async function openPublishBox(page: Page, leftPanel: LeftPanelPage, graph: { name: string; entity: string }): Promise<Locator> {
  await leftPanel.clickLayer(graph.name, 'swm');
  await expect(page.locator('.v10-entity-card').filter({ hasText: graph.entity })).toBeVisible({ timeout: 20_000 });
  const publish = page.getByTestId('widget-publish-vm-btn');
  await expect(publish).toBeVisible();
  return publish;
}

/** Answer every wallet read of the page with `answer`, from the next load on. */
async function answerWalletReads(page: Page, answer: ReturnType<typeof walletBalances>) {
  await page.route(WALLET_READS, (route) => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify(answer),
  }));
}

/** Create a PCA through the modal and return its number. */
async function createPca(conviction: PublishingConvictionPage): Promise<string> {
  await conviction.open();
  await conviction.createBtn.click();
  await expect(conviction.createModal).toBeVisible();
  await prepareDaemonCreateForm(conviction); // the devnet signs through the daemon hot wallet
  await conviction.createSubmit.click();
  await expect(conviction.createSuccess).toBeVisible({ timeout: 120_000 }); // on-chain createAccount
  const account = conviction.createSuccess.locator('strong').first();
  await expect(account).toHaveText(/^#[1-9]\d*$/);
  return (await account.innerText()).slice(1);
}

async function prepareDaemonCreateForm(
  conviction: { createModal: Locator; createTokensInput: Locator; createSubmit: Locator },
  tokens = '50000',
) {
  await conviction.createModal.getByLabel(/This node's hot wallet/i).check();
  await conviction.createTokensInput.fill(tokens);
  await expect(conviction.createSubmit).toBeEnabled({ timeout: 30_000 });
}

test.describe('Publisher Conviction tab (PCA)', () => {
  test.beforeEach(async ({ shell }) => {
    await shell.goto();
  });

  // ── Discovery / mount (S7 landing, S1 overview, 503 gate) ──────────────────

  test('opens from the header and mounts the PCA view', async ({ conviction, page }) => {
    await conviction.open();
    // On a PCA-enabled chain (the devnet is one) the feature IS deployed →
    // the live overview renders, not the 503 gate.
    expect(await conviction.isUnavailable()).toBe(false);
    await expect(conviction.view).toBeVisible();
    await expect(conviction.landing).toBeVisible(); // S7/S1 role-adaptive landing
    await page.screenshot({ path: `${SHOT_DIR}/s1-overview.png`, fullPage: true });
  });

  test('503 mount-gate short-circuits the tab on a network without PCA', async ({ conviction, page }) => {
    // usePcaAvailability probes GET /api/pca/0; a 503 with a non-RPC_* code →
    // isPcaFeatureUnavailable → the tab short-circuits to the EmptyState gate
    // (proposal §6.6/§8a). Route-mock it so the gate is exercised even on a chain
    // that HAS the PCA contract. Set the route BEFORE opening the tab (the probe
    // fires on mount).
    await page.route('**/api/pca/0*', (route) =>
      route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'FEATURE_UNAVAILABLE', code: 'FEATURE_UNAVAILABLE' }),
      }),
    );
    await conviction.open();
    expect(await conviction.isUnavailable()).toBe(true);
    await expect(conviction.recheckBtn).toBeVisible();
    await page.screenshot({ path: `${SHOT_DIR}/503-gate.png`, fullPage: true });
  });

  test('S1: core overview shows the owner Create-PCA affordance + the PCA ID check', async ({ conviction, page }) => {
    await conviction.open();
    // A fresh CORE node owns no PCAs → the role-adaptive landing (S7) leads with
    // the owner Create-PCA CTA, and "Already have a PCA?" offers the ID check.
    // Read-only, deterministic on an empty node.
    await expect(conviction.createBtn).toBeVisible();          // core/owner-capable
    await expect(conviction.checkInput.first()).toBeVisible(); // S1 ID check
    await page.screenshot({ path: `${SHOT_DIR}/s1-core-overview.png`, fullPage: true });
  });

  // ── Auth pattern (window.__DKG_TOKEN__) ────────────────────────────────────

  test('authed /api/pca/:id round-trips from the browser context', async ({ page }) => {
    // Bearer-token pattern UXUI/QA reuse for any authed probe: fetchApiInPage
    // attaches window.__DKG_TOKEN__ (injected by vite.config.ts), matching the
    // UI's own requests. The devnet has the PCA contracts, so the only answers are the
    // account or, when nothing has created #1 yet, that it doesn't exist.
    const res = await fetchApiInPage<{ accountId?: string; error?: string }>(page, '/api/pca/1');
    expect([200, 404]).toContain(res.status);
    if (res.status === 200) expect(res.json?.accountId).toBe('1');
  });

  // ── S2 create (MUTATING — owner-gated, commits TRAC), and what a fresh PCA shows ──

  test.describe('create flow (S2)', () => {
    test.describe.configure({ mode: 'serial' });
    /** The PCA the create test makes; it has no approved wallets. */
    let freshPca = '';

    // READ-ONLY: opens the modal + inspects fields, NEVER submits.
    test('create modal opens with tokens + primary-node fields (read-only, no submit)', async ({ conviction }) => {
      await conviction.open();
      await conviction.createBtn.click();
      await expect(conviction.createModal).toBeVisible();
      await expect(conviction.createTokensInput).toBeVisible();
      await expect(conviction.createPrimaryNode).toBeVisible(); // required (GitBook doc bug: it was omitted)
      // do NOT submit — submitting commits TRAC (see the @mutating test below)
    });

    test('INVARIANT 11: a fresh PCA says no wallets are approved and no publishes get the discount, + self-approve CTA @mutating', async ({ conviction }) => {
      // A fresh PCA grants ZERO self-discount until the owner approves its own
      // wallets (agentToAccountId[owner]==0 at mint). The success state must NOT
      // be a generic "Done — discounted" and MUST surface the approve-own-wallets CTA.
      freshPca = await createPca(conviction);
      // The zero-approved state, in the success copy's words: no wallet is on it yet, so nothing is discounted.
      await expect(conviction.createSuccess).toContainText(/No wallets are approved yet/i);
      await expect(conviction.createSuccess).toContainText(/no publishes get the discount/i);
      await expect(conviction.approveOwnWalletsCta).toBeVisible();
      await expect(conviction.approveOwnWalletsCta).toContainText(/Approve this node’s publishing \(operational\) wallets/);
    });

    test('S1: an owned PCA added by its number is listed with its data', async ({ conviction }) => {
      expect(freshPca, 'the create test has to provide the PCA').toBeTruthy();
      await conviction.open();
      await conviction.trackAccount(freshPca);
      const row = conviction.accountRow(freshPca);
      await expect(row).toHaveAttribute('data-state', 'loaded', { timeout: 30_000 });
      await expect(row).toContainText('50,000 TRAC');
      // No wallet is on it yet, so the owner is offered to approve some.
      await expect(row.getByRole('button', { name: 'Approve wallets' })).toBeVisible();
    });

    test('the bell says that a PCA without approved wallets gives no discount yet', async ({ conviction, header }) => {
      expect(freshPca, 'the create test has to provide the PCA').toBeTruthy();
      await conviction.seedTrackedIds([freshPca]);
      await header.openNotifications();
      const alert = conviction.bellAlert.filter({ hasText: `PCA #${freshPca} gives no discount yet` });
      await expect(alert).toBeVisible({ timeout: 45_000 });
      await alert.getByRole('button', { name: `Manage PCA #${freshPca}` }).click();
      await expect(conviction.detail).toBeVisible({ timeout: 30_000 });
    });

    test('S5 a11y: a wallet without a PCA is told "will fail" when it has no funds and "no discount" when it has', async ({ conviction, leftPanel, page }) => {
      expect(freshPca, 'the create test has to provide the PCA').toBeTruthy();
      // INVARIANT 6: a wallet no PCA covers pays the full price itself; without TRAC and gas the
      // publish would revert, so the page says so loudly and holds the button.
      // The wallet and its balances are prepared; that no PCA covers it is the chain's answer.
      const graph = await createSharedGraph('funds');
      const wallet = madeUpWallet();
      await answerWalletReads(page, walletBalances([wallet], '0', '0'));
      await conviction.seedTrackedIds([freshPca]);
      const publish = await openPublishBox(page, leftPanel, graph);
      await expect(conviction.eligibilityChip).toHaveAttribute('data-verdict', 'fallthrough-no-funds', { timeout: 30_000 });
      await expect(conviction.eligibilityChip).toHaveText('Publish will fail');
      await expect(conviction.eligibilityRole).toHaveAttribute('role', 'alert');
      await expect(publish).toHaveAttribute('aria-disabled', 'true');

      await page.unroute(WALLET_READS);
      await answerWalletReads(page, walletBalances([wallet], '1', '1000'));
      await page.reload();
      await openPublishBox(page, leftPanel, graph);
      await expect(conviction.eligibilityChip).toHaveAttribute('data-verdict', 'fallthrough', { timeout: 30_000 });
      await expect(conviction.eligibilityChip).toHaveText('No PCA discount');
      await expect(conviction.eligibilityRole).toHaveAttribute('role', 'alert');
      await expect(publish).not.toHaveAttribute('aria-disabled', 'true');
    });
  });

  // ── S4 approve wallets (@mutating) and the notice that follows from it ─────

  test('S4/S5 @mutating: approving this node’s wallets lists them, and the publish box then names the PCA and its discount', async ({ conviction, leftPanel, page }) => {
    // One PCA creation, one approval transaction per wallet, and the reads after them.
    test.setTimeout(240_000);
    // INVARIANT 1: what gets registered is the publish-tx msg.sender (op wallet),
    // copy says "approved publishing wallet". INVARIANT 5: one wallet ↔ one PCA.
    const graph = await createSharedGraph('discount');
    const pca = await createPca(conviction);
    await conviction.approveOwnWalletsCta.click();
    await expect(conviction.approveModal).toBeVisible(); // self mode, prefilled checklist
    await conviction.approveSubmit.click();
    // The approve confirms on-chain → the modal lists each signing wallet as
    // "approved on-chain". INVARIANT 1/5.
    await expect(conviction.approveModal.getByText(/approved on-chain/i).first()).toBeVisible({
      timeout: 120_000,
    });
    // The summary line comes after the last wallet; leaving earlier would stop the rest.
    await expect(conviction.approveModal.locator('.v10-pca-approve-summary')).toBeVisible({ timeout: 60_000 });

    // INVARIANT 9: before a publish the notice states the PCA's exact discount, not a saved amount.
    await conviction.seedTrackedIds([pca]);
    await openPublishBox(page, leftPanel, graph);
    await expect(conviction.eligibilityChip).toHaveAttribute('data-verdict', 'eligible', { timeout: 45_000 });
    await expect(conviction.eligibilityChip).toHaveText(new RegExp(`^Funded by PCA #${pca} \\([1-9]\\d*(\\.\\d+)?% discount\\)$`));
    await expect(conviction.eligibilityRole).toHaveAttribute('role', 'status');
  });

  // ── S5 publish-eligibility chip (pca-publish-eligibility) ──────────────────
  // It lives in the publish box of a graph's Shared Working Memory layer and shows only when
  // at least one PCA is tracked. What it says is checked above, for each verdict.

  // L11: guards that the notice is on the publish box at all, whatever it says, with the
  // node's own wallets and nothing prepared. The tracked list is browser-local, so this needs
  // no PCA on the chain. It must run on every devnet, so it has no way out: a missing graph,
  // entity or contract fails it.
  test('L11: publish-eligibility chip MOUNTS on the SWM publish CTA with a verdict role', async ({ conviction, leftPanel, page }) => {
    const graph = await createSharedGraph('notice');
    await conviction.open();
    expect(await conviction.isUnavailable(), 'the devnet has the PCA contracts').toBe(false);
    await conviction.seedTrackedIds(['1']);
    await openPublishBox(page, leftPanel, graph);

    await expect(conviction.publishEligibility).toBeVisible({ timeout: 20_000 });
    await expect(conviction.eligibilityRole).toBeVisible();
    await expect(conviction.eligibilityRole).toHaveAttribute('role', /^(alert|status)$/);
    await expect(conviction.eligibilityRole).not.toHaveText('');
  });

  // ── S3 manage detail (@mutating: needs an owned account) ───────────────────

  test('S3 @mutating: manage an owned PCA — detail shows top-up owner controls', async ({ conviction }) => {
    // Reachable only with an OWNED account: create one (devnet @mutating), then
    // open Manage from the success screen. Assert the STATIC owner-management
    // surface — the detail root and the top-up form — plus a non-destructive interaction (the top-up enable-toggle;
    // we NEVER submit, which would commit a real tx). We deliberately do NOT
    // assert the per-wallet agent rows: those depend on the per-wallet
    // registration probe whose timing flaked the old S4 assertion. §8A: the
    // owner-write controls are live because the node owns its just-created PCA
    // (owner == primary signer).
    await createPca(conviction);
    await conviction.createModal.getByRole('button', { name: /^Manage PCA/ }).click();

    // The detail tab renders the owner-management surface.
    await expect(conviction.detail).toBeVisible({ timeout: 30_000 });
    // The top-up owner control renders.
    await expect(conviction.topUpBtn).toBeVisible();
    // Non-destructive interaction: "Add funds" is disabled until a valid amount
    // is entered — filling the field enables it. We never click it (that commits).
    await expect(conviction.topUpBtn).toBeDisabled();
    await conviction.topUpInput.fill('100');
    await expect(conviction.topUpBtn).toBeEnabled();
  });

  // ── S6 edge onboarding (read-only) ─────────────────────────────────────────

  test('S6: edge node shows the get-sponsored onboarding panel', async ({ conviction, page }) => {
    // Every devnet node is a core node, so the page gets this node's own status with the role
    // changed to edge, and wallets made up here, which no PCA covers.
    const status = await fetchApiInPage<Record<string, unknown>>(page, '/api/status');
    expect(status.ok, 'the node answers its status').toBe(true);
    await page.route(/\/api\/status(\?|$)/, (route) => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ ...status.json, nodeRole: 'edge' }),
    }));
    const openPanel = async () => {
      await page.reload();
      await conviction.open();
      await expect(conviction.landing).toContainText(/Node role: Edge/);
      await conviction.landing.getByRole('button', { name: 'Get added to a PCA' }).first().click();
      await expect(conviction.getSponsoredPanel).toBeVisible();
    };
    const copyAll = conviction.getSponsoredPanel.getByText(/^Copy all \d+$/);
    const noWallets = conviction.getSponsoredPanel.getByTestId('pca-sponsor-no-wallets');

    // An edge node is offered to get added first (a core node: to create a PCA). The panel must
    // not claim there are no wallets when the node reported some.
    const wallets = [madeUpWallet(), madeUpWallet(), madeUpWallet()];
    await answerWalletReads(page, walletBalances(wallets, '1', '0'));
    await openPanel();
    await expect(page.getByTestId('pca-ways-in').locator('button').first()).toHaveAccessibleName('Get added to a PCA');
    await expect(copyAll).toHaveText('Copy all 3', { timeout: 10_000 });
    await expect(noWallets).toHaveCount(0);
    await page.screenshot({ path: `${SHOT_DIR}/s6-edge-get-sponsored.png`, fullPage: true });

    // And it does say so when there really are none.
    await page.unroute(WALLET_READS);
    await answerWalletReads(page, walletBalances([], '0', '0'));
    await openPanel();
    await expect(noWallets).toBeVisible({ timeout: 10_000 });
    await expect(copyAll).toHaveCount(0);
  });
});
