// @vitest-environment happy-dom
// Operate › Earnings, Settlement and Wallets: how this node is paid (from served
// to reward, the share in its two parts, who receives it), why receipts earn
// only once landed in their epoch (with what the last landing came to), and
// every wallet with its job.
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OperateView } from '../src/ui/marketplace/views/OperateView.js';
import { useSubpages } from '../src/ui/marketplace/subpages.js';
import { createFixtureNode, fixtureNodeFetch } from '../src/ui/marketplace/api/fixture-node.js';
import { FIXTURE_IDS } from '../src/ui/marketplace/api/fixtures.js';
import { editedNode } from './helpers/marketplace-nodes.js';
import { MISSING_COPY, byTestId, click, render, type, unmountAll, useNode, waitForText } from './helpers/marketplace-render.js';

const operate = () => React.createElement(OperateView);
const text = (c: HTMLElement, id: string) => byTestId(c, id)?.textContent ?? '';
const on = (sub: 'earnings' | 'landing' | 'wallets') => useSubpages.setState({ operate: sub });

/** The fixture node with its landing page's last landing as given, and Land now answering `land` when given. */
function landingNode(lastLanding: unknown, land?: unknown): void {
  const node = fixtureNodeFetch(createFixtureNode('active'));
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (land !== undefined && String(input) === '/api/marketplace/seller/land') return new Response(JSON.stringify(land), { status: 200, headers: { 'Content-Type': 'application/json' } });
    const res = await node(input, init);
    if (String(input) !== '/api/marketplace/seller/landing') return res;
    return new Response(JSON.stringify({ ...(await res.json()), lastLanding }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
}

describe('marketplace Operate › Earnings', () => {
  afterEach(async () => { await unmountAll(); useSubpages.setState({ operate: 'services' }); });

  it('goes from served to reward in five steps, with the share as its two parts and who receives it', async () => {
    useNode('active');
    on('earnings');
    const c = await render(operate());
    await waitForText(c, 'How this node is paid: epoch 664');
    const flow = text(c, 'mkt-earn-flow');
    for (const step of ['Served0.25 TRAC414 calls answered', 'Settled0.23 TRAC360 receipts on chain', 'Counted0.2 TRACinside the buyers\' budgets', 'Share of the pool4.0%of 12.5 TRAC funded so far', 'Reward≈ 0.5 TRACgross, before the split']) {
      expect(flow).toContain(step);
    }
    expect(text(c, 'mkt-earn-waiting')).toContain('52 receipts worth 0.0213 TRAC wait to settle.');
    const share = text(c, 'mkt-earn-share');
    expect(share).toContain('By value settled5.0%');
    expect(share).toContain('By value at the stake factor3.0%');
    expect(share).toContain('0.12 of the 4 TRAC counted across the network, each node\'s value at its stake factor');
    expect(share).toContain('The chain blends the two by the epoch\'s λ of 0.5: 50.0% by value, 50.0% at the stake factor.');
    expect(share).not.toContain('average');
    expect(byTestId(c, 'mkt-earn-noproof')).toBeNull();
    expect(share).toContain('Share used for the reward4.0%');
    expect(text(c, 'mkt-earn-split')).toContain('10.0%: about 0.05 TRAC to this node\'s operator');
    expect(text(c, 'mkt-earn-split')).toContain('90.0%: about 0.45 TRAC, shared by stake');
    expect(byTestId(c, 'mkt-earn-ended')?.querySelectorAll('tbody tr')).toHaveLength(3);
    expect(text(c, 'mkt-earn-ended')).toContain('5.8%');
    expect(text(c, 'mkt-earn-costs')).toContain('0.0012 ETH of gas for 3 batches, from the operational wallet');
    expect(c.textContent).not.toContain(MISSING_COPY);
  });

  it('says the chain pays no reward without a proof in the epoch', async () => {
    editedNode('active', (method, url, body) => { if (method === 'GET' && url === '/api/marketplace/seller/earnings') body.proved = false; });
    on('earnings');
    const c = await render(operate());
    await waitForText(c, 'How this node is paid: epoch 664');
    expect(text(c, 'mkt-earn-noproof')).toContain('This node has no proof in epoch 664 yet. Without one, the chain pays it no reward for the epoch.');
  });

  it('lands what waits from the notice, simulated on the fixture node', async () => {
    const node = useNode('active');
    on('earnings');
    const c = await render(operate());
    await waitForText(c, 'wait to settle');
    await click(byTestId(c, 'mkt-earn-land'));
    expect(node.writes.map((w) => `${w.method} ${w.path}`)).toEqual(['POST /api/marketplace/seller/land']);
  });
});

describe('marketplace Operate › Settlement', () => {
  afterEach(async () => { await unmountAll(); useSubpages.setState({ operate: 'services' }); });

  it('says what waits to land and by when, what landing depends on, and what would be lost on shutdown', async () => {
    useNode('active');
    on('landing');
    const c = await render(operate());
    await waitForText(c, '52 receipts wait to settle');
    expect(text(c, 'mkt-landing-proof')).toContain('Proved this epoch');
    expect(text(c, 'mkt-landing-gas')).toContain('The 2 operational wallets hold 0.048 ETH');
    expect(text(c, 'mkt-landing-gas')).toContain('Enough for about 114 batches at this epoch\'s gas. Each batch is sent from one that has gas.');
    const flow = text(c, 'mkt-landing-flow');
    // Each receipt in the state it is in now: not running totals.
    for (const step of ['Waiting to be sent32served, in no batch yet', 'On their way20in a batch sent, not settled yet', 'Settled3600.23 TRAC in 3 batches', 'Not counted22 refused on chain, 0 missed']) expect(flow).toContain(step);
    expect(text(c, 'mkt-landing-epoch')).toContain('Each of this epoch\'s 414 receipts is counted once, in the state it is in now.');
    const batches = byTestId(c, 'mkt-landing-batches')!;
    expect(batches.querySelectorAll('tbody tr')).toHaveLength(4);
    expect(batches.querySelector('tr[data-reverted="true"]')?.textContent).toContain('Reverted');
    expect(batches.querySelector('a[href^="https://base-sepolia.blockscout.com/tx/0x"]')).not.toBeNull();
    expect(text(c, 'mkt-landing-shutdown')).toContain('52 receipts worth 0.0213 TRAC are not settled. They count only if they settle before epoch 664 ends.');
    expect(text(c, 'mkt-land-result')).toBe('Batches settled: 1, with 120 receipts. 0 refused.');
  });

  it('saves the landing settings to the node, from now', async () => {
    const node = useNode('active');
    on('landing');
    const c = await render(operate());
    await waitForText(c, 'Settlement settings');
    expect(byTestId(c, 'mkt-landing-save')?.hasAttribute('disabled')).toBe(true);
    // The node's own defaults, in its config's terms: every 120 minutes, sooner at half of what a budget has left, stop 180 s before the end.
    expect((byTestId(c, 'mkt-landing-every') as HTMLInputElement).value).toBe('120');
    expect((byTestId(c, 'mkt-landing-share') as HTMLInputElement).value).toBe('50');
    expect((byTestId(c, 'mkt-landing-stop') as HTMLInputElement).value).toBe('180');
    await type(byTestId(c, 'mkt-landing-share'), '101');
    expect(text(c, 'mkt-landing-settings')).toContain('a share from 0 to 100%');
    await type(byTestId(c, 'mkt-landing-share'), '25');
    await type(byTestId(c, 'mkt-landing-every'), '60');
    await click(byTestId(c, 'mkt-landing-save'));
    await waitForText(c, 'Saved to the node config. It applies when the node restarts.');
    expect(node.writes).toEqual([{ method: 'PUT', path: '/api/marketplace/seller/landing/settings', body: { landingIntervalMinutes: 60, nearLimitShare: 0.25, stopServingSeconds: 180 } }]);
  });

  const tx = `0x${'b1'.repeat(32)}`;
  const reports: Array<[string, unknown, string]> = [
    ['stopped', { stopped: 'end-margin' }, 'Nothing settled: too close to the epoch\'s end'],
    ['waiting', { sent: [], refused: 2, waiting: true }, 'Nothing settled yet: receipts are waiting to be ready. 2 refused.'],
    ['empty', { sent: [], refused: 1, waiting: false }, 'Nothing settled. 1 refused.'],
    ['sent', { sent: [{ txHash: tx, items: 120, value: '1', valueTrac: '0.0', counted: '1', countedTrac: '0.0' }, { txHash: tx, items: 30, value: '1', valueTrac: '0.0', counted: '1', countedTrac: '0.0' }], refused: 3, waiting: false },
      'Batches settled: 2, with 150 receipts. 3 refused.'],
  ];
  for (const [what, lastLanding, words] of reports) {
    it(`words the last landing when it ${what === 'sent' ? 'sent batches' : `was ${what}`}`, async () => {
      landingNode(lastLanding);
      on('landing');
      const c = await render(operate());
      await waitForText(c, 'wait to settle');
      expect(text(c, 'mkt-land-result')).toBe(words);
    });
  }

  const answers: Array<[string, unknown, string]> = [
    ['stopped', { batches: [], stopped: 'not-due' }, 'Nothing settled: no settlement is due yet'],
    ['waiting', { batches: [], refused: 0, waiting: true }, 'Nothing settled yet: receipts are waiting to be ready. 0 refused.'],
    ['empty', { batches: [], refused: 4, waiting: false }, 'Nothing settled. 4 refused.'],
  ];
  for (const [what, answer, words] of answers) {
    it(`words a Settle now that was ${what}`, async () => {
      landingNode(null, answer);
      on('landing');
      const c = await render(operate());
      await waitForText(c, 'wait to settle');
      expect(byTestId(c, 'mkt-land-result')).toBeNull();
      await click(byTestId(c, 'mkt-landing-land'));
      await waitForText(c, words);
      expect(text(c, 'mkt-land-result')).toBe(words);
    });
  }
});

describe('marketplace Operate › Wallets', () => {
  afterEach(async () => { await unmountAll(); useSubpages.setState({ operate: 'services' }); });

  it('lists every wallet with its roles and what it can pay for, with no wallet fixed for gas or offers', async () => {
    useNode('active');
    on('wallets');
    const c = await render(operate());
    await waitForText(c, 'No wallet is fixed for gas or for offers');
    const row = (address: string) => byTestId(c, `mkt-wallet-${address}`);
    expect(row(FIXTURE_IDS.sellerWallet)?.textContent).toContain('Operational');
    expect(row(FIXTURE_IDS.sellerWallet)?.textContent).toContain('Can pay the gas for settlements, not offers: an offer costs about 0.4 TRAC.');
    expect(row(FIXTURE_IDS.nodeWallet)?.textContent).toContain('Operational');
    expect(row(FIXTURE_IDS.buyerWallet)?.textContent).toContain('Pays the plan: enough for about 8 more epochs.');
    expect(row(FIXTURE_IDS.publisherWallet)?.textContent).toContain('Publishes this node\'s knowledge. The marketplace does not use it.');
    // An offer needs one wallet with both its TRAC and gas: none has the TRAC.
    expect(text(c, 'mkt-wallets-offers')).toContain('No operational wallet holds the 0.4 TRAC an offer costs');
    expect(byTestId(c, 'mkt-wallets-shared')).toBeNull();
  });

  it('warns when the buyer wallet is also an operational wallet', async () => {
    useNode('ended');
    on('wallets');
    const c = await render(operate());
    await waitForText(c, 'is also an operational wallet');
    expect(byTestId(c, `mkt-wallet-${FIXTURE_IDS.buyerWallet}`)?.textContent).toContain('Operational');
  });
});
