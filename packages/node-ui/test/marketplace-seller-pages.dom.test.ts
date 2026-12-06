// @vitest-environment happy-dom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ServicesView } from '../src/ui/marketplace/views/ServicesView.js';
import { EarningsView } from '../src/ui/marketplace/views/EarningsView.js';
import { FIXTURE_IDS, fixtureFetch } from '../src/ui/marketplace/api/fixtures.js';
import { fmtAt } from '../src/ui/marketplace/amounts.js';
import { MISSING_COPY, byTestId, click, render, type, unmountAll, useFixtureNode, waitForText } from './helpers/marketplace-render.js';

const services = () => React.createElement(ServicesView);
const earnings = () => React.createElement(EarningsView);

type Json = Record<string, unknown>;

/** The fixture node, its seller's offerings listed as `listings` says, in their order. */
function listingNode(listings: Array<Json | null>): void {
  const node = fixtureFetch('active');
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const res = await node(input, init);
    if ((init?.method ?? 'GET') !== 'GET' || String(input) !== '/api/marketplace/seller') return res;
    const body = await res.json() as { offerings: Json[] };
    body.offerings.forEach((o, i) => { o.listing = listings[i]; });
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
}

describe('marketplace My services and Earnings', () => {
  afterEach(unmountAll);

  it('says whether each offer is listed: listed, not for want of TRAC with when it is tried again, or withdrawn', async () => {
    const retryAt = 1_800_000_000;
    listingNode([
      { listed: true, kaId: '81', validUntilEpoch: 666, withdrawn: false },
      { listed: false, problem: 'no-trac', retryAt, message: 'No publisher wallet holds enough TRAC to publish to Verifiable Memory' },
      { listed: false, kaId: '83', validUntilEpoch: 664, withdrawn: true },
    ]);
    const c = await render(services());
    await waitForText(c, 'Listed until epoch 666');
    const line = (serviceId: string) => byTestId(c, `mkt-listing-${serviceId}`);
    expect(line(FIXTURE_IDS.qwen14b)?.getAttribute('data-state')).toBe('listed');
    expect(line(FIXTURE_IDS.qwen7b)?.getAttribute('data-state')).toBe('not-listed');
    // The problem in plain words, then when it is tried again; the node's own words only beneath.
    const [plain, detail] = Array.from(line(FIXTURE_IDS.qwen7b)?.children ?? []).map((e) => e.textContent);
    expect(plain).toBe(`Not listed: this node needs TRAC to publish its offer · trying again at ${fmtAt(retryAt)}`);
    expect(detail).toBe('No publisher wallet holds enough TRAC to publish to Verifiable Memory');
    expect(line(FIXTURE_IDS.mistral24b)?.getAttribute('data-state')).toBe('withdrawn');
    expect(line(FIXTURE_IDS.mistral24b)?.textContent).toBe('Withdrawn from the catalog');
    expect(c.textContent).not.toContain(MISSING_COPY);
  });

  it('says nothing of listing on a node without the module that publishes offers', async () => {
    listingNode([null, null, null]);
    const c = await render(services());
    await waitForText(c, 'My services');
    expect(byTestId(c, `mkt-ask-${FIXTURE_IDS.qwen14b}`)).toBeTruthy();
    expect(c.querySelectorAll('[data-testid^="mkt-listing-"]')).toHaveLength(0);
  });

  it('shows each offering\'s backend and prices, and what selling needs, on My services', async () => {
    useFixtureNode('active');
    const c = await render(services());
    await waitForText(c, 'Epoch 664 ends in 15 h. A price is fixed inside an epoch: a new one starts with epoch 665.');
    // A 10.1.3 node does not say where its next price comes from: a set price holds one epoch, and the page says so.
    expect(byTestId(c, `mkt-next-price-${FIXTURE_IDS.qwen7b}`)?.textContent).toBe("Epoch 665: 0.32 µTRAC. After that, the price in this node's settings again");
    expect(byTestId(c, `mkt-next-price-${FIXTURE_IDS.qwen14b}`)?.textContent).toBe('Epoch 665: the same price');
    expect(c.textContent).toContain('A price you set here applies to epoch 665 only.');
    expect(byTestId(c, `mkt-ask-${FIXTURE_IDS.mistral24b}`)?.getAttribute('data-connector')).toBe('down');
    // Profile, sharding table, stake and proof each draw a check icon, named for screen readers.
    expect(byTestId(c, 'mkt-operate-gate')?.querySelectorAll('svg[aria-label="yes"]').length).toBe(4);
    expect(byTestId(c, 'mkt-operate-gate')?.textContent).toBe('Core nodeProfileIn the sharding tableStake 50,000 of 50,000 TRAC minimumProved this epoch');
    expect(byTestId(c, 'mkt-selling-as')?.textContent).toContain('This node sells as seller 12.');
    expect(byTestId(c, 'mkt-ops-wallet')?.textContent).toContain('0.042 ETH');
    expect(c.textContent).not.toContain(MISSING_COPY);
  });

  it('says a set price stays, and names this node, where the node reports both', async () => {
    const node = fixtureFetch('active');
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await node(input, init);
      if ((init?.method ?? 'GET') !== 'GET' || String(input) !== '/api/marketplace/seller') return res;
      const body = await res.json() as { offerings: Json[]; name?: string };
      body.name = 'testnet-core-1';
      body.offerings.forEach((o, i) => { o.nextPriceSource = i === 1 ? 'set' : 'config'; });
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    const c = await render(services());
    await waitForText(c, 'until you change it');
    expect(byTestId(c, `mkt-next-price-${FIXTURE_IDS.qwen7b}`)?.textContent).toBe('From epoch 665: 0.32 µTRAC, until you change it');
    expect(byTestId(c, `mkt-next-price-${FIXTURE_IDS.qwen14b}`)?.textContent).toBe("From epoch 665: 0.6 µTRAC, the price in this node's settings");
    expect(c.textContent).toContain('A price you set here starts with epoch 665 and stays until you change it.');
    expect(byTestId(c, 'mkt-selling-as')?.textContent).toContain('This node sells as testnet-core-1 #12.');
  });

  it('shows on Earnings what this node served, what is on chain and waiting, the reward\'s parts and ended epochs', async () => {
    useFixtureNode('active');
    const c = await render(earnings());
    await waitForText(c, 'What this node served: epoch 664');
    const served = byTestId(c, 'mkt-ledger');
    expect(served?.textContent).toContain('Served0.2513 TRAC');
    expect(served?.textContent).toContain('Recorded on chain0.23 TRAC360 receipts');
    expect(served?.textContent).toContain('Waiting to be recorded0.0213 TRAC52 receipts');
    expect(served?.textContent).toContain('414 calls answered');
    expect(byTestId(c, 'mkt-not-counted')?.textContent).toMatch(/^0\.03 TRAC on chain is not shown as counted toward the reward\./);
    const reward = byTestId(c, 'mkt-reward');
    expect(reward?.textContent).toContain('Paid by all buyers12.5 TRAC');
    // A 10.1.3 node gives no estimate during the epoch; the page says so rather than working one out.
    expect(reward?.textContent).toContain('This node does not report an estimate during the epoch yet.');
    expect(byTestId(c, 'mkt-ended')?.textContent).toContain('1.8 TRAC');
    // The calls are listed where the node lists them; a 10.1.3 node does not, and only that card says so.
    await waitForText(c, 'This node does not list the calls it served yet.');
    expect(c.querySelector('[data-testid="mkt-off"]')).toBeNull();
    await click(byTestId(c, 'mkt-batches-toggle'));
    expect(byTestId(c, 'mkt-batches')?.textContent).toContain('120 receipts');
    expect(c.textContent).not.toContain(MISSING_COPY);
  });

  it('lists the calls this node served, and the reward so far, where the node reports them', async () => {
    const node = fixtureFetch('active');
    const at = 1_796_140_812;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/marketplace/seller/activity') {
        return new Response(JSON.stringify({ epoch: 664, pruned: false, calls: [
          { callId: `0x${'9c'.repeat(32)}`, at, serviceId: FIXTURE_IDS.qwen14b, subscriptionId: `0x${'71'.repeat(32)}`, budgetIndex: 0, buyer: `0x${'b1'.repeat(20)}`,
            units: 44, value: '1056000000000000', valueTrac: '0.001056', state: 'landed', tx: `0x${'5d'.repeat(32)}`, counted: '1056000000000000', countedTrac: '0.001056' },
        ] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      const res = await node(input, init);
      if (String(input) !== '/api/marketplace/seller') return res;
      const body = await res.json() as { thisEpoch: Json };
      body.thisEpoch.grossSoFar = '500000000000000000'; body.thisEpoch.grossSoFarTrac = '0.5';
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    const c = await render(earnings());
    await waitForText(c, 'On chain');
    const rows = byTestId(c, 'mkt-served-calls-rows');
    expect(rows?.textContent).toContain('qwen2.5-14b-instruct');
    expect(rows?.querySelector('tbody tr')?.textContent).toMatch(/qwen2\.5-14b-instruct0xb1b1.*44.*TRACOn chain\s*0x5d5d/);
    expect(byTestId(c, 'mkt-reward')?.textContent).toContain('Estimated reward≈ 0.5 TRAC');
  });

  it('sets the next epoch\'s price in wei per token on My services, and sends receipts now on Earnings', async () => {
    const writes: Array<{ url: string; body: unknown }> = [];
    const node = fixtureFetch('active');
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method && init.method !== 'GET') writes.push({ url: String(input), body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined });
      return node(input, init);
    });
    const c = await render(services());
    await waitForText(c, 'Epoch 664');
    await type(byTestId(c, `mkt-ask-input-${FIXTURE_IDS.qwen14b}`), '0.55');
    await click(byTestId(c, `mkt-ask-queue-${FIXTURE_IDS.qwen14b}`));
    await waitForText(c, 'Epoch 665: 0.55 µTRAC');
    const e = await render(earnings());
    await waitForText(e, 'What this node served');
    await click(byTestId(e, 'mkt-land-now'));
    await waitForText(e, 'Last send: 1 transaction, 32 receipts recorded on chain, 0 refused.');
    expect(writes).toEqual([
      { url: `/api/marketplace/seller/offerings/${FIXTURE_IDS.qwen14b}/price`, body: { price: '550000000000' } },
      { url: '/api/marketplace/seller/land', body: {} },
    ]);
  });

  const tx = `0x${'b1'.repeat(32)}`;
  const reports: Array<[string, unknown, string]> = [
    ['stopped', { stopped: 'end-margin' }, 'Nothing sent: too close to the epoch\'s end.'],
    ['waiting', { sent: [], refused: 2, waiting: true }, 'Last send: nothing recorded yet, as no receipt was ready. 2 refused.'],
    ['empty', { sent: [], refused: 1, waiting: false }, 'Last send: nothing recorded on chain, 1 refused.'],
    ['sent', { sent: [{ txHash: tx, items: 120, value: '1', valueTrac: '0.0', counted: '1', countedTrac: '0.0' }, { txHash: tx, items: 30, value: '1', valueTrac: '0.0', counted: '1', countedTrac: '0.0' }], refused: 3, waiting: false },
      'Last send: 2 transactions, 150 receipts recorded on chain, 3 refused.'],
  ];
  for (const [what, lastLanding, text] of reports) {
    it(`words the last landing when it ${what === 'sent' ? 'sent batches' : `was ${what}`}`, async () => {
      const node = fixtureFetch('active');
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const res = await node(input, init);
        if (String(input) !== '/api/marketplace/seller') return res;
        return new Response(JSON.stringify({ ...(await res.json()), lastLanding }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      });
      const c = await render(earnings());
      await waitForText(c, 'What this node served: epoch 664');
      expect(byTestId(c, 'mkt-land-result')?.textContent).toBe(text);
    });
  }

  const answers: Array<[string, unknown, string]> = [
    ['stopped', { batches: [], stopped: 'not-due' }, 'Nothing sent: no send is due yet.'],
    ['waiting', { batches: [], refused: 0, waiting: true }, 'Last send: nothing recorded yet, as no receipt was ready. 0 refused.'],
    ['empty', { batches: [], refused: 4, waiting: false }, 'Last send: nothing recorded on chain, 4 refused.'],
  ];
  for (const [what, answer, text] of answers) {
    it(`words a Land now that was ${what}`, async () => {
      const node = fixtureFetch('active');
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === '/api/marketplace/seller/land') return new Response(JSON.stringify(answer), { status: 200, headers: { 'Content-Type': 'application/json' } });
        return node(input, init);
      });
      const c = await render(earnings());
      await waitForText(c, 'Last send: 1 transaction, 120 receipts recorded on chain, 0 refused.');
      await click(byTestId(c, 'mkt-land-now'));
      await waitForText(c, text);
      expect(byTestId(c, 'mkt-land-result')?.textContent).toBe(text);
    });
  }

  it('shows no landing line before the first landing', async () => {
    const node = fixtureFetch('active');
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await node(input, init);
      if (String(input) !== '/api/marketplace/seller') return res;
      return new Response(JSON.stringify({ ...(await res.json()), lastLanding: null }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    const c = await render(earnings());
    await waitForText(c, 'What this node served: epoch 664');
    expect(byTestId(c, 'mkt-land-result')).toBeNull();
  });

  for (const [page, view] of [['My services', services], ['Earnings', earnings]] as const) {
    it(`says what selling needs when it is off, on ${page}`, async () => {
      useFixtureNode('off');
      const c = await render(view());
      await waitForText(c, 'Selling is off on this node');
      expect(byTestId(c, 'mkt-operate-inactive')).toBeTruthy();
    });
  }
});
