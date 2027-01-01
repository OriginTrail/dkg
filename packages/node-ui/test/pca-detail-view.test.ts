import { ContractFunctionRevertedError } from 'viem';
// @vitest-environment happy-dom
//
// D1 — ConvictionDetailView (S3): §8A owner-gating (owner actions enabled only
// when owner == wallets[0]) and consequence-naming deregister confirm.

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetchPca: vi.fn(),
  fetchWalletsBalances: vi.fn(),
  fetchContextGraphs: vi.fn(),
  listPcaAgents: vi.fn(),
  pcaTopUp: vi.fn(),
  pcaSettle: vi.fn(),
  pcaSetPrimaryNode: vi.fn(),
  pcaRemoveAgent: vi.fn(),
  registerContextGraph: vi.fn(),
  listPcaContracts: vi.fn(),
  publicClientFor: vi.fn(),
  // The renew path renders the real CreatePcaModal → the §3b picker + B1 probe.
  pcaAgentAccount: vi.fn(),
  listDesignatableNodes: vi.fn(),
  walletOwnerActionSubmitter: vi.fn(),
  walletTopUp: vi.fn(),
  walletPrimary: vi.fn(),
  walletDeregisterAgent: vi.fn(),
}));

vi.mock('../src/ui/api.js', async (orig) => {
  const actual = await orig<typeof import('../src/ui/api.js')>();
  return { ...actual, ...mocks };
});

vi.mock('../src/ui/web3/clients.js', () => ({
  publicClientFor: mocks.publicClientFor,
}));

vi.mock('../src/ui/web3/walletOwnerActionSubmitter.js', async (orig) => {
  const actual = await orig<typeof import('../src/ui/web3/walletOwnerActionSubmitter.js')>();
  return {
    ...actual,
    walletOwnerActionSubmitter: mocks.walletOwnerActionSubmitter,
  };
});

const { ConvictionDetailView } = await import('../src/ui/pages/conviction/ConvictionDetailView.js');
const { useAgentsStore } = await import('../src/ui/stores/agents.js');
const { usePcaStore } = await import('../src/ui/stores/pca.js');
const { useWalletStore } = await import('../src/ui/stores/wallet.js');
const { HttpError } = await import('../src/ui/api.js');
const { WalletTxStepError, WalletReceiptWaitError } = await import('../src/ui/web3/walletTxError.js');

const W0 = '0x9A3f000000000000000000000000000000000E41D';
const CONNECTED_OWNER = '0x' + 'd'.repeat(40);
const CONTRACTS = {
  nft: `0x${'11'.repeat(20)}`,
  token: `0x${'22'.repeat(20)}`,
  chainId: 'base:84532',
  rpcUrls: ['https://rpc.example'],
};
const PCA_SCOPE = 'base:84532:0x1111111111111111111111111111111111111111:0x2222222222222222222222222222222222222222';

function snap(over: Record<string, unknown> = {}) {
  return {
    accountId: '7', owner: W0, committedTRAC: '0', committedTRACTrac: '100000.0',
    baseEpochAllowance: '850000000000000000000', topUpBuffer: '0', topUpBufferTrac: '12500.0',
    createdAtEpoch: 1, expiresAtEpoch: 1560, createdAtTimestamp: 1, expiresAtTimestamp: 9_999_999_999,
    discountBps: 3000, agentCount: 4, lastSettledWindow: 1283, fullySwept: false, ...over,
  };
}

async function render(node: React.ReactElement) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  await act(async () => { root.render(node); });
  return { container, unmount: async () => { await act(async () => root.unmount()); container.remove(); } };
}
async function waitForText(c: HTMLElement, text: string) {
  const started = Date.now(); let last = '';
  while (Date.now() - started < 1500) {
    last = c.textContent ?? '';
    if (last.includes(text)) return;
    await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
  }
  throw new Error(`Timed out waiting for "${text}" in "${last}"`);
}
const btn = (c: HTMLElement, sel: string) => c.querySelector(sel) as HTMLButtonElement;
function setInputValue(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}
const findBtn = (c: HTMLElement, text: string) =>
  Array.from(c.querySelectorAll('button')).find((b) => b.textContent === text)!;

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  document.body.innerHTML = '';
  vi.clearAllMocks();
  useAgentsStore.getState().setNodeStatus({ blockExplorerUrl: null });
  usePcaStore.setState({ scopeKey: null, trackedIds: [], createPending: null, topUpPending: {}, createPendingPersisted: false });
  usePcaStore.getState().setScope(PCA_SCOPE);
  useWalletStore.setState({
    provider: null,
    providerInfo: null,
    address: null,
    chainId: null,
    expectedChainId: null,
    bootstrap: null,
  });
  mocks.listPcaContracts.mockResolvedValue(CONTRACTS);
  mocks.publicClientFor.mockReturnValue({
    getTransactionReceipt: vi.fn(async () => {
      throw new Error('receipt pending');
    }),
  });
  mocks.fetchContextGraphs.mockResolvedValue({ contextGraphs: [] });
  mocks.fetchPca.mockImplementation(async (_id: string, key?: string) =>
    key ? { ...snap(), probedKey: { key, registered: key.toLowerCase() === W0.toLowerCase() } } : snap(),
  );
  // B3 — default to the happy full-list path (W0 = this node's wallet, approved).
  mocks.listPcaAgents.mockResolvedValue({ accountId: '7', agents: [W0] });
  // Renew → real CreatePcaModal: stub the picker list + B1 probe (no real fetch).
  mocks.pcaAgentAccount.mockResolvedValue({ agent: '', accountId: null });
  mocks.listDesignatableNodes.mockResolvedValue({ nodes: [], total: 0, nextStart: null });
  mocks.walletOwnerActionSubmitter.mockReturnValue({
    create: vi.fn(),
    registerAgent: vi.fn(),
    deregisterAgent: mocks.walletDeregisterAgent,
    topUp: mocks.walletTopUp,
    setPrimaryNode: mocks.walletPrimary,
    settle: vi.fn(),
  });
});
afterEach(() => {
  document.body.innerHTML = '';
  localStorage.clear();
  usePcaStore.getState().setScope(null);
  usePcaStore.setState({ scopeKey: null, trackedIds: [], createPending: null, topUpPending: {}, createPendingPersisted: false });
});

describe('ConvictionDetailView §8A owner-gating', () => {
  it('enables owner actions when owner == wallets[0]', async () => {
    mocks.fetchWalletsBalances.mockResolvedValue({ wallets: [W0], balances: [{ address: W0, eth: '1', trac: '5', symbol: 'TRAC' }], chainId: '84532', rpcUrl: null });
    const { container, unmount } = await render(React.createElement(ConvictionDetailView, { accountId: '7' }));
    await waitForText(container, 'Funding');
    expect(container.textContent).not.toContain('Only the PCA owner wallet');
    await unmount();
  });

  it('disables owner actions for a non-owner', async () => {
    mocks.fetchWalletsBalances.mockResolvedValue({ wallets: ['0xSomeoneElse0000000000000000000000000000'], balances: [], chainId: '84532', rpcUrl: null });
    const { container, unmount } = await render(React.createElement(ConvictionDetailView, { accountId: '7' }));
    await waitForText(container, 'connect the PCA owner wallet');
    expect(btn(container, '[data-testid="pca-topup-btn"]').disabled).toBe(true);
    await unmount();
  });

  it('non-owner: gates top-up, approve, AND renew, while the wallet probe stays enabled (§8A matrix)', async () => {
    // Guards the section split (#1348): the single ownerWritesEnabled gate must
    // reach EVERY owner-write control across FundingSection / PublishingWalletsSection /
    // LifecycleSection — not silently drop on approve or renew — and must NOT gate the probe.
    mocks.fetchWalletsBalances.mockResolvedValue({ wallets: ['0xSomeoneElse0000000000000000000000000000'], balances: [], chainId: '84532', rpcUrl: null });
    const { container, unmount } = await render(React.createElement(ConvictionDetailView, { accountId: '7' }));
    await waitForText(container, 'connect the PCA owner wallet');
    const byText = (t: string) => Array.from(container.querySelectorAll('button')).find((b) => (b.textContent ?? '').includes(t));
    expect(btn(container, '[data-testid="pca-topup-btn"]').disabled).toBe(true);
    expect(btn(container, '[data-testid="pca-renew-btn"]').disabled).toBe(true);
    expect(byText('Approve publishing wallet')?.disabled).toBe(true);
    // The wallet probe is deliberately ungated — available to everyone.
    expect(byText('Check')?.disabled).toBe(false);
    await unmount();
  });

  it('does not render deferred settlement or context-graph controls', async () => {
    mocks.fetchWalletsBalances.mockResolvedValue({ wallets: [W0], balances: [], chainId: '84532', rpcUrl: null });
    const { container, unmount } = await render(React.createElement(ConvictionDetailView, { accountId: '7' }));
    await waitForText(container, 'Funding');
    expect(container.textContent).not.toContain('Settlement');
    expect(container.textContent).not.toContain('Context-graph binding');
    expect(container.querySelector('[data-testid="pca-settle-btn"]')).toBeNull();
    await unmount();
  });

  it('explains each tile in its tooltip and links the primer from the title band (R1, R4)', async () => {
    mocks.fetchWalletsBalances.mockResolvedValue({ wallets: [W0], balances: [], chainId: '84532', rpcUrl: null });
    const { container, unmount } = await render(React.createElement(ConvictionDetailView, { accountId: '7' }));
    await waitForText(container, 'Funding');
    const tip = (id: string) => container.querySelector(`[data-stat-id="${id}"]`)?.getAttribute('title');
    expect(tip('buffer')).toBe('TRAC the owner added on top of the commitment. Publishes use it once the current billing period’s share of the committed TRAC runs out.');
    // Billing periods are creation-anchored, epoch-long windows, not the network's numbered epochs.
    expect(tip('per-epoch')).toBe('The committed TRAC is split into equal shares, one for each billing period. A billing period is an epoch long, counted from when the PCA was created. This is one period’s share.');
    expect(tip('wallets')).toBe('Wallets approved to publish with this PCA, out of 100.');
    expect(container.querySelector('.v10-pca-detail-band [data-testid="pca-primer-link"]')?.textContent).toBe('What is a PCA?');
    await unmount();
  });

  // M8 — a probe that returns 200-without-probedKey is "couldn't determine", never
  // a false "NOT approved" (manual probe tool + the per-wallet row).
  it('the manual Probe and the wallet row both say "couldn’t determine" on a probe with no probedKey (M8)', async () => {
    mocks.fetchWalletsBalances.mockResolvedValue({ wallets: [W0], balances: [], chainId: '84532', rpcUrl: null });
    // The per-wallet probe ROW only exists in the B3-degrade fallback — force it.
    mocks.listPcaAgents.mockRejectedValue(new HttpError(503, 'unavailable', { error: 'unavailable' }));
    mocks.fetchPca.mockImplementation(async () => snap()); // snap() never carries probedKey → registered null
    const { container, unmount } = await render(React.createElement(ConvictionDetailView, { accountId: '7' }));
    await waitForText(container, 'Check a wallet');
    // Per-wallet row settles to couldn't-determine, not "not approved".
    await waitForText(container, 'couldn’t determine');
    expect(container.textContent).not.toContain('not approved');
    // Manual probe tool agrees.
    setInputValue(container.querySelector('.v10-pca-address-crux input.v10-form-input') as HTMLInputElement, '0x' + '1'.repeat(40));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    await act(async () => { findBtn(container, 'Check').dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    await waitForText(container, 'Couldn’t check whether');
    await unmount();
  });

  // L3 — a wallets-balances outage must read "can't confirm ownership", not flip
  // to a definitive "this node isn't the owner".
  it('shows "can’t confirm ownership" + Retry (not a false non-owner) when the wallets fetch errors (L3)', async () => {
    mocks.fetchWalletsBalances.mockRejectedValue(new Error('balances down'));
    const { container, unmount } = await render(React.createElement(ConvictionDetailView, { accountId: '7' }));
    await waitForText(container, 'can’t confirm who owns PCA #7');
    expect(container.textContent).not.toContain('isn’t the owner');
    expect(Array.from(container.querySelectorAll('button')).some((b) => b.textContent === 'Retry')).toBe(true);
    await unmount();
  });

  // #1470 loading-window flash fix — while the wallet balances LOAD, a daemon-owned PCA must show a
  // neutral "Confirming ownership…" affordance (unknown/loading): NOT a read-only/external
  // "Owner-only" flash, and NOT a false "Couldn't load"/Retry (they haven't failed, they're
  // loading). Owner controls stay gated for the brief window, then enable once balances resolve.
  // RED without the split: old `walletsUnknown = !wb && !!wbError` was FALSE during loading, so a
  // wallets[0]-undefined daemon PCA misclassified as external → "Owner-only" + read-only.
  it('loading-window: a daemon-owned PCA reads "Confirming ownership…" (no error/Retry, not Owner-only) while balances load, then enables once ready', async () => {
    // Snapshot resolves daemon-owned (owner == W0). Balances stay PENDING → wallet list loading.
    let resolveBalances!: (value: unknown) => void;
    mocks.fetchWalletsBalances.mockImplementationOnce(
      () => new Promise((resolve) => { resolveBalances = resolve; }),
    );
    const { container, unmount } = await render(React.createElement(ConvictionDetailView, { accountId: '7' }));
    // During the balances load: neutral loading affordance, NOT a false error and NOT a definitive
    // non-owner; writes gated. (Renew needs no amount input, so its disabled state is a clean gate.)
    await waitForText(container, 'Confirming ownership');
    expect(container.textContent).not.toContain('Only the PCA owner wallet');
    expect(container.textContent).not.toContain("Couldn't load this node's wallets"); // no false failure copy
    expect(container.textContent).not.toContain("can't confirm ownership");
    expect(container.textContent).not.toContain('isn’t the owner');
    expect(Array.from(container.querySelectorAll('button')).some((b) => b.textContent === 'Retry')).toBe(false); // no Retry while loading
    expect(btn(container, '[data-testid="pca-renew-btn"]').disabled).toBe(true);
    // Balances resolve as this node's wallet (== owner W0) → daemon-owned → owner controls enable.
    await act(async () => {
      resolveBalances({ wallets: [W0], balances: [{ address: W0, eth: '1', trac: '5', symbol: 'TRAC' }], chainId: '84532', rpcUrl: null });
    });
    const started = Date.now();
    while (Date.now() - started < 1500 && btn(container, '[data-testid="pca-renew-btn"]')?.disabled) {
      await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
    }
    expect(btn(container, '[data-testid="pca-renew-btn"]').disabled).toBe(false);
    expect(container.textContent).not.toContain('Confirming ownership');
    await unmount();
  });

  it('deregister uses a consequence-naming two-step confirm', async () => {
    mocks.fetchWalletsBalances.mockResolvedValue({ wallets: [W0], balances: [], chainId: '84532', rpcUrl: null });
    const { container, unmount } = await render(React.createElement(ConvictionDetailView, { accountId: '7' }));
    // W0 probes registered → a Remove button appears in its agent row.
    await waitForText(container, 'approved');
    const remove = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Remove')!;
    expect(remove).toBeTruthy();
    await act(async () => { remove.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    // Confirm step names the consequence + exposes the deregister anchor.
    await waitForText(container, 'will pay the direct cost');
    expect(container.querySelector('[data-testid="pca-deregister-btn"]')).toBeTruthy();
    await unmount();
  });

  // C6 — owner-mode S3 write interactions: assert each helper fires with the
  // right args + the success feedback renders (the dropped-payload regression
  // class the gating/error-only tests couldn't catch).
  const OWNER_WB = { wallets: [W0], balances: [{ address: W0, eth: '1', trac: '5', symbol: 'TRAC' }], chainId: '84532', rpcUrl: null };

  it('sends a primary node above Number.MAX_SAFE_INTEGER without rounding', async () => {
    const node = '9007199254740993';
    mocks.fetchWalletsBalances.mockResolvedValue(OWNER_WB);
    mocks.fetchPca.mockResolvedValue(snap({ primaryNode: '1' }));
    mocks.pcaSetPrimaryNode.mockImplementation(async () => {
      mocks.fetchPca.mockResolvedValue(snap({ primaryNode: node }));
      return { accountId: '7', primaryNode: node, txHash: '0xabc' };
    });
    const { container, unmount } = await render(React.createElement(ConvictionDetailView, { accountId: '7' }));
    await waitForText(container, 'Funding');
    const button = btn(container, '[data-testid="pca-primary-btn"]');
    expect(button.disabled).toBe(true);
    setInputValue(container.querySelector('input[aria-label="New primary node ID"]') as HTMLInputElement, node);
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    await act(async () => { button.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(mocks.pcaSetPrimaryNode).toHaveBeenCalledWith('7', node);
    await waitForText(container, 'Primary node changed');
    await waitForText(container, `Node #${node}`);
    await act(async () => {
      setInputValue(container.querySelector<HTMLInputElement>('input[aria-label="New primary node ID"]')!, node);
    });
    expect(btn(container, '[data-testid="pca-primary-btn"]').disabled).toBe(true);
    await unmount();
  });

  it('owner Top-up fires pcaTopUp(id, amount) and renders the success result (C6)', async () => {
    mocks.fetchWalletsBalances.mockResolvedValue(OWNER_WB);
    mocks.pcaTopUp.mockResolvedValue({ accountId: '7', addedTokens: '100', txHash: '0xabc' });
    const { container, unmount } = await render(React.createElement(ConvictionDetailView, { accountId: '7' }));
    await waitForText(container, 'Funding');
    setInputValue(container.querySelector('input[aria-label="Top-up amount in TRAC"]') as HTMLInputElement, '100');
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    await act(async () => { btn(container, '[data-testid="pca-topup-btn"]').dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(mocks.pcaTopUp).toHaveBeenCalledWith('7', '100');
    await waitForText(container, 'Added');
    expect(container.querySelector('[data-testid="pca-action-result"]')).toBeTruthy();
    await unmount();
  });

  it('owner deregister confirm fires pcaRemoveAgent(id, wallet) (C6)', async () => {
    mocks.fetchWalletsBalances.mockResolvedValue(OWNER_WB);
    mocks.pcaRemoveAgent.mockResolvedValue({ accountId: '7', agent: W0, deregistered: true });
    const { container, unmount } = await render(React.createElement(ConvictionDetailView, { accountId: '7' }));
    await waitForText(container, 'approved');
    await act(async () => { Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Remove')!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    await waitForText(container, 'will pay the direct cost');
    await act(async () => { container.querySelector('[data-testid="pca-deregister-btn"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(mocks.pcaRemoveAgent).toHaveBeenCalledWith('7', W0);
    await unmount();
  });

  // W2 — a top-up 504 carrying a broadcast txHash means the tx MAY be on-chain; warn
  // (don't say "try again") so a retry can't lock a SECOND top-up.
  it('W2 — top-up 504 with a txHash warns "may be on-chain", not "try again"', async () => {
    mocks.fetchWalletsBalances.mockResolvedValue(OWNER_WB);
    mocks.pcaTopUp.mockRejectedValue(new HttpError(504, 'TIMEOUT', { code: 'TIMEOUT', txHash: '0xabc' }));
    const { container, unmount } = await render(React.createElement(ConvictionDetailView, { accountId: '7' }));
    await waitForText(container, 'Funding');
    setInputValue(container.querySelector('input[aria-label="Top-up amount in TRAC"]') as HTMLInputElement, '100');
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    await act(async () => { btn(container, '[data-testid="pca-topup-btn"]').dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    await waitForText(container, 'may already be on-chain');
    const warn = container.querySelector('[data-testid="pca-action-warning"]')!;
    expect(warn.getAttribute('role')).toBe('alert');
    expect(warn.textContent).toContain('0xabc');
    expect(warn.textContent).toContain('or you could top up twice');
    expect(container.textContent).not.toContain('temporarily unavailable');
    await unmount();
  });

  it('M9 — pending top-up polls the stored exact hash and does not expose manual clear/retry', async () => {
    const getTransactionReceipt = vi.fn(async ({ hash }: { hash: string }) => {
      expect(hash).toBe('0xpendingtopup');
      return { status: 'success' };
    });
    mocks.publicClientFor.mockReturnValue({ getTransactionReceipt });
    usePcaStore.setState({
      topUpPending: {
        '7': {
          accountId: '7',
          ownerEoa: W0,
          submittedAt: Date.now(),
          txHash: '0xpendingtopup',
          tokens: '100',
          previousTopUpBufferTrac: '12500.0',
        },
      },
    });
    mocks.fetchWalletsBalances.mockResolvedValue(OWNER_WB);
    const { container, unmount } = await render(React.createElement(ConvictionDetailView, { accountId: '7' }));
    await waitForText(container, 'Top-up confirmed on-chain.');
    expect(getTransactionReceipt).toHaveBeenCalledWith({ hash: '0xpendingtopup' });
    expect(container.textContent).not.toContain('Clear after verifying');
    expect(usePcaStore.getState().topUpPending['7']).toBeUndefined();
    await unmount();
  });

  it('M9 — a mined-but-REVERTED pending top-up clears the marker + shows the revert error, never a false success', async () => {
    // usePendingTopUpReconciliation fund-sensitive recovery branch: a reverted receipt
    // must NOT present a failed top-up as confirmed, and must free the button (clear pending).
    const getTransactionReceipt = vi.fn(async ({ hash }: { hash: string }) => {
      expect(hash).toBe('0xpendingtopup');
      return { status: 'reverted' };
    });
    mocks.publicClientFor.mockReturnValue({ getTransactionReceipt });
    usePcaStore.setState({
      topUpPending: {
        '7': {
          accountId: '7',
          ownerEoa: W0,
          submittedAt: Date.now(),
          txHash: '0xpendingtopup',
          tokens: '100',
          previousTopUpBufferTrac: '12500.0',
        },
      },
    });
    mocks.fetchWalletsBalances.mockResolvedValue(OWNER_WB);
    const { container, unmount } = await render(React.createElement(ConvictionDetailView, { accountId: '7' }));
    await waitForText(container, 'The pending top-up transaction reverted on-chain.');
    expect(usePcaStore.getState().topUpPending['7']).toBeUndefined();
    expect(container.textContent).not.toContain('Top-up confirmed on-chain.');
    await unmount();
  });

  it('keeps the primary receipt separate while the top-up still needs approval', async () => {
    useWalletStore.setState({
      provider: { request: vi.fn() } as any,
      providerInfo: null,
      address: CONNECTED_OWNER as `0x${string}`,
      chainId: 84532,
      expectedChainId: 84532,
      bootstrap: CONTRACTS,
    });
    mocks.fetchWalletsBalances.mockResolvedValue(OWNER_WB);
    mocks.fetchPca.mockResolvedValue(snap({ owner: CONNECTED_OWNER, primaryNode: '1' }));
    const topUp = Promise.withResolvers<never>();
    const change = Promise.withResolvers<never>();
    let approval!: (event: unknown) => void;
    mocks.walletOwnerActionSubmitter.mockImplementation(({ onProgress }) => ({
      topUp: (...args: unknown[]) => { approval = onProgress; return mocks.walletTopUp(...args); },
      setPrimaryNode: (...args: unknown[]) => {
        onProgress({ step: 'action', state: 'submitted', txHash: '0xprimary' });
        return mocks.walletPrimary(...args);
      },
    }));
    mocks.walletTopUp.mockImplementation(() => topUp.promise);
    mocks.walletPrimary.mockImplementation(() => change.promise);
    const { container, unmount } = await render(React.createElement(ConvictionDetailView, { accountId: '7' }));
    try {
      await waitForText(container, 'It signs top-ups, wallet approvals');
      await act(async () => {
        setInputValue(container.querySelector<HTMLInputElement>('input[aria-label="New primary node ID"]')!, '42');
        setInputValue(container.querySelector<HTMLInputElement>('input[aria-label="Top-up amount in TRAC"]')!, '100');
      });
      await act(async () => { btn(container, '[data-testid="pca-topup-btn"]').click(); });
      await act(async () => { btn(container, '[data-testid="pca-primary-btn"]').click(); });
      expect(mocks.walletTopUp).toHaveBeenCalledTimes(1);
      expect(mocks.walletPrimary).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain('Waiting for on-chain confirmation');
      expect(container.textContent).toContain('Confirm on your device (1 of 2): approve TRAC');
      await act(async () => {
        approval({ step: 'approve', state: 'confirmed', txHash: '0xapproval' });
        approval({ step: 'action', state: 'active' });
      });
      expect(container.textContent).toContain('Confirm on your device (2 of 2): top up');
      expect(container.textContent).toContain('Waiting for on-chain confirmation');
      await act(async () => { change.reject(new WalletReceiptWaitError('0xprimary', new Error('timeout'), 'action')); });
      expect(container.textContent).toContain('0xprimary');
      expect(container.textContent).not.toContain('Waiting for on-chain confirmation');
      expect(container.textContent).toContain('Confirm on your device (2 of 2): top up');
    } finally {
      await act(async () => {
        if (mocks.walletTopUp.mock.calls.length) topUp.reject(new Error('cancelled'));
        if (mocks.walletPrimary.mock.calls.length) change.reject(new Error('cancelled'));
      });
      await unmount();
    }
  });

  async function submitConnectedPrimary(scenario: string, error: Error, feedback: string) {
    useWalletStore.setState({
      provider: { request: vi.fn() } as any,
      providerInfo: null,
      address: CONNECTED_OWNER as `0x${string}`,
      chainId: 84532,
      expectedChainId: 84532,
      bootstrap: CONTRACTS,
    });
    mocks.fetchWalletsBalances.mockResolvedValue(OWNER_WB);
    mocks.fetchPca.mockResolvedValue(snap({ owner: CONNECTED_OWNER, primaryNode: '1' }));
    mocks.walletPrimary.mockImplementation(async () => {
      const { onProgress } = mocks.walletOwnerActionSubmitter.mock.calls.at(-1)![0];
      onProgress({ step: 'action', state: 'failed', error });
      throw error;
    });
    const { container, unmount } = await render(React.createElement(ConvictionDetailView, { accountId: '7' }));
    try {
      await waitForText(container, 'It signs top-ups, wallet approvals');
      setInputValue(container.querySelector('input[aria-label="New primary node ID"]') as HTMLInputElement, '42');
      await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
      mocks.fetchPca.mockClear();
      if (scenario.startsWith('transferred')) mocks.fetchPca.mockResolvedValue(snap({
        owner: scenario === 'transferred' ? '0x' + 'e'.repeat(40) : W0, primaryNode: '1',
      }));
      await act(async () => { btn(container, '[data-testid="pca-primary-btn"]').dispatchEvent(new MouseEvent('click', { bubbles: true })); });
      expect(mocks.fetchPca).toHaveBeenCalled();
      if (scenario.startsWith('transferred')) expect(mocks.walletPrimary).not.toHaveBeenCalled();
      else expect(mocks.walletPrimary).toHaveBeenCalledExactlyOnceWith('7', '42');
      expect(mocks.pcaSetPrimaryNode).not.toHaveBeenCalled();
      await waitForText(container, feedback);
      return { container, unmount };
    } catch (failure) {
      await unmount();
      throw failure;
    }
  }

  it.each([
    ['epoch limit', new WalletTxStepError('action', Object.assign(new ContractFunctionRevertedError({
      abi: [], functionName: 'setPrimaryNode', message: 'reverted: PrimaryNodeChangeRateLimited',
    }), { data: { errorName: 'PrimaryNodeChangeRateLimited', args: [] } })), 'Try again next epoch.'],
    ['transferred', new Error('must not sign'), 'owner wallet'],
    ['transferred to W0', new Error('must not sign'), 'owner wallet'],
    ['refused', new WalletTxStepError('action', Object.assign(new Error('user rejected'), { code: 4001 })), 'You rejected the primary node change'],
  ] as const)('resolves the wallet owner again without falling back to the daemon on a %s primary change', async (scenario, error, feedback) => {
    const { container, unmount } = await submitConnectedPrimary(scenario, error, feedback);
    try {
      expect(container.textContent).not.toContain('Primary node changed to');
    } finally { await unmount(); }
  });

  it('blocks stale writes and reconciles a delayed primary-node receipt without losing edits', async () => {
    const error = new WalletReceiptWaitError('0xpendingprimary', new Error('timeout'), 'action');
    const { container, unmount } = await submitConnectedPrimary('unconfirmed', error, '0xpendingprimary');
    try {
      expect(container.textContent).not.toContain('Wallet transaction failed');
      expect(container.textContent).toContain('may still confirm');
      const submit = btn(container, '[data-testid="pca-primary-btn"]');
      expect(submit.disabled).toBe(true);
      await act(async () => { submit.click(); });
      expect(mocks.walletPrimary).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain('0xpendingprimary');
      const check = submit.closest('section')!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
      await act(async () => { check.click(); });
      expect(submit.disabled).toBe(false);
      expect(container.textContent).toContain('0xpendingprimary');
      const recheck = Array.from(submit.closest('section')!.querySelectorAll('button'))
        .find(button => button.textContent === 'Recheck')!;
      const remove = Array.from(container.querySelectorAll('button')).find(button => button.textContent === 'Remove')!;
      await act(async () => { remove.click(); });
      const confirm = btn(container, '[data-testid="pca-deregister-btn"]');
      expect(confirm.disabled).toBe(false);
      expect(submit.disabled).toBe(false);
      mocks.fetchPca.mockRejectedValueOnce(new Error('temporarily offline'));
      await act(async () => { recheck.click(); });
      await waitForText(container, 'Couldn’t refresh this account.');
      expect(confirm.disabled).toBe(true);
      await act(async () => { confirm.click(); });
      expect(mocks.walletDeregisterAgent).not.toHaveBeenCalled();
      expect(container.textContent).toContain('0xpendingprimary');
      expect(submit.disabled).toBe(true);
      const retry = Array.from(container.querySelectorAll('button')).find(button => button.textContent === 'Retry')!;
      await act(async () => { retry.click(); });
      expect(container.textContent).not.toContain('Couldn’t refresh this account.');
      expect(submit.disabled).toBe(false);
      await act(async () => { check.click(); });
      await act(async () => { recheck.click(); });
      await waitForText(container, 'It signs top-ups, wallet approvals');
      expect(container.textContent).toContain('0xpendingprimary');
      expect(submit.disabled).toBe(true);
      expect(mocks.walletPrimary).toHaveBeenCalledTimes(1);
      await act(async () => { check.click(); });
      await act(async () => { setInputValue(container.querySelector<HTMLInputElement>('input[aria-label="New primary node ID"]')!, '43'); });
      mocks.fetchPca.mockResolvedValue(snap({ owner: CONNECTED_OWNER, primaryNode: '42' }));
      await act(async () => { recheck.click(); });
      await waitForText(container, 'It signs top-ups, wallet approvals');
      const input = container.querySelector<HTMLInputElement>('input[aria-label="New primary node ID"]')!;
      expect(input.disabled).toBe(false);
      expect(input.value).toBe('43');
      expect(container.textContent).not.toContain('0xpendingprimary');
      expect(container.textContent).not.toContain('Wallet transaction failed');
      expect(container.textContent).toContain('Node #42');
      await act(async () => { setInputValue(input, '42'); });
      expect(btn(container, '[data-testid="pca-primary-btn"]').disabled).toBe(true);
      await act(async () => { setInputValue(input, '43'); });
      expect(btn(container, '[data-testid="pca-primary-btn"]').disabled).toBe(false);
      expect(mocks.walletPrimary).toHaveBeenCalledTimes(1);
      expect(container.textContent).not.toContain('Primary node changed to');
    } finally { await unmount(); }
  });

  it('wallet top-up action rejection after approval uses step-aware allowance copy', async () => {
    useWalletStore.setState({
      provider: { request: vi.fn() } as any,
      providerInfo: null,
      address: CONNECTED_OWNER as `0x${string}`,
      chainId: 84532,
      expectedChainId: 84532,
      bootstrap: CONTRACTS,
    });
    mocks.fetchWalletsBalances.mockResolvedValue({ wallets: [W0], balances: [], chainId: '84532', rpcUrl: null });
    mocks.fetchPca.mockResolvedValue(snap({ owner: CONNECTED_OWNER }));
    mocks.walletTopUp.mockRejectedValue(
      new WalletTxStepError('action', Object.assign(new Error('user rejected'), { code: 4001 })),
    );

    const { container, unmount } = await render(React.createElement(ConvictionDetailView, { accountId: '7' }));
    await waitForText(container, 'It signs top-ups, wallet approvals');
    setInputValue(container.querySelector('input[aria-label="Top-up amount in TRAC"]') as HTMLInputElement, '100');
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    await act(async () => { btn(container, '[data-testid="pca-topup-btn"]').dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    await waitForText(container, 'The TRAC allowance is set');
    await unmount();
  });

  it('wallet-owned detail copy asks to switch network before signing when wrong-network disables writes', async () => {
    useWalletStore.setState({
      provider: { request: vi.fn() } as any,
      providerInfo: null,
      address: CONNECTED_OWNER as `0x${string}`,
      chainId: 1,
      expectedChainId: 84532,
      bootstrap: CONTRACTS,
    });
    mocks.fetchWalletsBalances.mockResolvedValue({ wallets: [W0], balances: [], chainId: '84532', rpcUrl: null });
    mocks.fetchPca.mockResolvedValue(snap({ owner: CONNECTED_OWNER }));

    const { container, unmount } = await render(React.createElement(ConvictionDetailView, { accountId: '7' }));
    await waitForText(container, 'Your connected wallet is the PCA owner wallet, but it’s on another network.');
    expect(container.textContent).not.toContain('It signs top-ups, wallet approvals');
    // T4 (#1468) — the wrong-network gate must reach EVERY owner-write control across the
    // Funding / PublishingWallets / Lifecycle sections, not just top-up.
    const byText = (t: string) => Array.from(container.querySelectorAll('button')).find((b) => (b.textContent ?? '').includes(t));
    expect(btn(container, '[data-testid="pca-topup-btn"]').disabled).toBe(true);
    expect(btn(container, '[data-testid="pca-renew-btn"]').disabled).toBe(true);
    expect(byText('Approve publishing wallet')?.disabled).toBe(true);
    // ...but the wallet probe stays available to everyone (deliberately ungated).
    expect(byText('Check')?.disabled).toBe(false);
    await unmount();
  });

  it('W2 — top-up 504 with NO txHash stays retryable ("try again"), no warning', async () => {
    mocks.fetchWalletsBalances.mockResolvedValue(OWNER_WB);
    mocks.pcaTopUp.mockRejectedValue(new HttpError(504, 'TIMEOUT', { code: 'TIMEOUT' })); // no txHash
    const { container, unmount } = await render(React.createElement(ConvictionDetailView, { accountId: '7' }));
    await waitForText(container, 'Funding');
    setInputValue(container.querySelector('input[aria-label="Top-up amount in TRAC"]') as HTMLInputElement, '100');
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    await act(async () => { btn(container, '[data-testid="pca-topup-btn"]').dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    await waitForText(container, 'temporarily unavailable');
    expect(container.querySelector('[data-testid="pca-action-warning"]')).toBeNull();
    await unmount();
  });

  it('W2 — top-up 400 InvalidAmount keeps the validation copy (no warning)', async () => {
    mocks.fetchWalletsBalances.mockResolvedValue(OWNER_WB);
    mocks.pcaTopUp.mockRejectedValue(new HttpError(400, 'InvalidAmount', { error: 'InvalidAmount' }));
    const { container, unmount } = await render(React.createElement(ConvictionDetailView, { accountId: '7' }));
    await waitForText(container, 'Funding');
    setInputValue(container.querySelector('input[aria-label="Top-up amount in TRAC"]') as HTMLInputElement, '100');
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    await act(async () => { btn(container, '[data-testid="pca-topup-btn"]').dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    await waitForText(container, 'greater than 0');
    expect(container.querySelector('[data-testid="pca-action-warning"]')).toBeNull();
    await unmount();
  });
});

// B3 — the S3 "Publishing wallets" section renders the FULL approved set from
// listPcaAgents (GET /api/pca/:id/agents), retiring P0's count-only caveat, and
// degrades to the probe-only this-node-wallets view when the route is unavailable.
describe('ConvictionDetailView B3 — live approved-wallet table', () => {
  const EXTERNAL = '0xExternal0000000000000000000000000000A1b2';
  const OWNER_WB = { wallets: [W0], balances: [{ address: W0, eth: '1', trac: '5', symbol: 'TRAC' }], chainId: '84532', rpcUrl: null };

  it('renders the FULL approved list (incl. wallets NOT on this node) and retires the count-only caveat', async () => {
    mocks.fetchWalletsBalances.mockResolvedValue({ wallets: [W0], balances: [], chainId: '84532', rpcUrl: null });
    mocks.listPcaAgents.mockResolvedValue({ accountId: '7', agents: [W0, EXTERNAL] });
    const { container, unmount } = await render(React.createElement(ConvictionDetailView, { accountId: '7' }));
    await waitForText(container, 'Approved publishing wallets:');
    const rows = container.querySelectorAll('[data-testid="pca-agent-row"]');
    expect(rows.length).toBe(2); // includes the EXTERNAL wallet the node can't probe
    // The node's own wallet is badged; the caveat is gone once the full list renders.
    expect(container.textContent).toContain('approved, this node');
    expect(container.textContent).not.toContain('not the full list');
    await unmount();
  });

  it('shows a real 0-approved empty state (200 + agents: []), still no caveat', async () => {
    mocks.fetchWalletsBalances.mockResolvedValue({ wallets: [W0], balances: [], chainId: '84532', rpcUrl: null });
    mocks.listPcaAgents.mockResolvedValue({ accountId: '7', agents: [] });
    const { container, unmount } = await render(React.createElement(ConvictionDetailView, { accountId: '7' }));
    await waitForText(container, 'No approved publishing wallets yet.');
    expect(container.textContent).not.toContain('not the full list');
    await unmount();
  });

  it('degrades to the probe-only this-node view + count caveat when listPcaAgents fails (503/404)', async () => {
    mocks.fetchWalletsBalances.mockResolvedValue({ wallets: [W0], balances: [], chainId: '84532', rpcUrl: null });
    mocks.listPcaAgents.mockRejectedValue(new HttpError(503, 'unavailable', { error: 'unavailable' }));
    const { container, unmount } = await render(React.createElement(ConvictionDetailView, { accountId: '7' }));
    await waitForText(container, 'This node’s wallets:');
    // The P0 caveat is restored as the honest degrade signal.
    expect(container.textContent).toContain('not the full list');
    // The node's own wallet still resolves via the per-row probe (W0 → approved).
    await waitForText(container, 'approved');
    await unmount();
  });

  it('owner Remove on a listed wallet fires pcaRemoveAgent(id, addr) (full-list path)', async () => {
    mocks.fetchWalletsBalances.mockResolvedValue(OWNER_WB);
    mocks.listPcaAgents.mockResolvedValue({ accountId: '7', agents: [W0] });
    mocks.pcaRemoveAgent.mockResolvedValue({ accountId: '7', agent: W0, deregistered: true });
    const { container, unmount } = await render(React.createElement(ConvictionDetailView, { accountId: '7' }));
    await waitForText(container, 'Approved publishing wallets:');
    await act(async () => { findBtn(container, 'Remove').dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    // D (#1357) — W0 is this node's own wallet, so the confirm names that consequence.
    await waitForText(container, 'one of this node’s own signing wallets');
    await act(async () => { container.querySelector('[data-testid="pca-deregister-btn"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(mocks.pcaRemoveAgent).toHaveBeenCalledWith('7', W0);
    // D2 (#1357) — the deregister success now renders (was a dead state).
    await waitForText(container, 'Removed');
    expect(container.querySelector('[data-testid="pca-remove-result"]')).toBeTruthy();
    await unmount();
  });

  // A (#1357) — a failed listPcaAgents for the CURRENT account must NOT render a
  // previous account's list. The guard keys the full-list render on agentsData.accountId
  // === accountId; a mismatch (stale) falls through to the probe-only degrade.
  it('A — stale agentsData (different accountId) does NOT render under the new header (degrades)', async () => {
    mocks.fetchWalletsBalances.mockResolvedValue({ wallets: [W0], balances: [], chainId: '84532', rpcUrl: null });
    // The list resolves for a DIFFERENT account than the one being viewed (#7).
    mocks.listPcaAgents.mockResolvedValue({ accountId: '999', agents: [EXTERNAL] });
    const { container, unmount } = await render(React.createElement(ConvictionDetailView, { accountId: '7' }));
    // Falls to the degrade (probe-only this-node view + caveat), NOT the stale list.
    await waitForText(container, 'This node’s wallets:');
    expect(container.textContent).toContain('not the full list'); // degrade caveat
    expect(container.textContent).not.toContain(EXTERNAL.slice(0, 10)); // the stale wallet is NOT shown
    await unmount();
  });

  it('A — stale account snapshot (different accountId) does NOT render owner actions under the route id', async () => {
    mocks.fetchWalletsBalances.mockResolvedValue({ wallets: [W0], balances: [], chainId: '84532', rpcUrl: null });
    mocks.fetchPca.mockResolvedValue(snap({ accountId: '999', owner: EXTERNAL }));
    const { container, unmount } = await render(React.createElement(ConvictionDetailView, { accountId: '7' }));
    await waitForText(container, 'Couldn’t load PCA #7');
    expect(container.textContent).not.toContain(EXTERNAL.slice(0, 10));
    expect(container.querySelector('[data-testid="pca-topup-submit"]')).toBeNull();
    await unmount();
  });
});

// GAP-4/5 — the S3 detail view opts into the EXTENDED snapshot and renders a remaining-
// allowance budget item + a primaryNode readout; both degrade-to-nothing when the
// best-effort extended fields are absent (never a false value). Coverage spine unchanged.
describe('ConvictionDetailView GAP-4/5 — budget widget + primaryNode', () => {
  it('requests the EXTENDED snapshot (so the budget widget has remainingAllowance)', async () => {
    mocks.fetchWalletsBalances.mockResolvedValue({ wallets: [W0], balances: [], chainId: '84532', rpcUrl: null });
    const { unmount } = await render(React.createElement(ConvictionDetailView, { accountId: '7' }));
    // The primary snapshot fetch (no key) opts in to extended; the per-wallet probes don't.
    expect(mocks.fetchPca).toHaveBeenCalledWith('7', undefined, { extended: true });
    await unmount();
  });

  it('renders remaining-allowance + primaryNode when the extended fields are present', async () => {
    mocks.fetchWalletsBalances.mockResolvedValue({ wallets: [W0], balances: [], chainId: '84532', rpcUrl: null });
    mocks.fetchPca.mockImplementation(async (_id: string, key?: string) =>
      key
        ? { ...snap(), probedKey: { key, registered: true } }
        : snap({ remainingAllowance: '500000000000000000000', remainingAllowanceTrac: '500.0', currentEpoch: 1290, primaryNode: '42', lastPrimaryNodeChangeEpoch: 1288 }),
    );
    const { container, unmount } = await render(React.createElement(ConvictionDetailView, { accountId: '7' }));
    await waitForText(container, 'Remaining this epoch');
    expect(container.textContent).toContain('500');
    expect(container.textContent).toContain('Node #42');
    await unmount();
  });

  it('omits the budget widget items when the extended fields are absent (read-failed degrade)', async () => {
    mocks.fetchWalletsBalances.mockResolvedValue({ wallets: [W0], balances: [], chainId: '84532', rpcUrl: null });
    // default snap() carries no extended fields.
    const { container, unmount } = await render(React.createElement(ConvictionDetailView, { accountId: '7' }));
    await waitForText(container, 'Top-up buffer');
    expect(container.textContent).not.toContain('Remaining this epoch');
    expect(container.textContent).not.toContain('Primary node');
    await unmount();
  });

  it('primaryNode "0" reads "None set" (vs a real node id)', async () => {
    mocks.fetchWalletsBalances.mockResolvedValue({ wallets: [W0], balances: [], chainId: '84532', rpcUrl: null });
    mocks.fetchPca.mockImplementation(async (_id: string, key?: string) =>
      key ? { ...snap(), probedKey: { key, registered: true } } : snap({ primaryNode: '0' }),
    );
    const { container, unmount } = await render(React.createElement(ConvictionDetailView, { accountId: '7' }));
    await waitForText(container, 'None set');
    expect(container.textContent).not.toContain('Node #');
    await unmount();
  });
});
