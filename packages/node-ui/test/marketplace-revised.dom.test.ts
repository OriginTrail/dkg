// @vitest-environment happy-dom
// The revised marketplace pages: Overview, "Ask the agent" on every page, preferring a
// seller from Browse, and the fields a newer node reports (OriginTrail/dkg#4033 to #4037):
// failed calls set aside apart, sellers by name. A 10.1.3 node sends none of these, and the
// other suites check that the pages stay honest without them.
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OverviewView } from '../src/ui/marketplace/views/OverviewView.js';
import { MarketplaceView } from '../src/ui/marketplace/views/MarketplaceView.js';
import { useMarketplaceDraftStore } from '../src/ui/marketplace/draftStore.js';
import { useAgentAskStore } from '../src/ui/stores/agentAsk.js';
import { useLayoutStore } from '../src/ui/stores/layout.js';
import { FIXTURE_IDS, fixtureFetch } from '../src/ui/marketplace/api/fixtures.js';
import { MISSING_COPY, byTestId, click, flush, render, type, unmountAll, useFixtureNode, waitForText } from './helpers/marketplace-render.js';
import { editedNode, plans, waitUntil, type Json } from './helpers/marketplace-nodes.js';

/** The fixture node with the marketplace off for selling only: buying answers, every /seller route says it is off. */
function buyingOnlyNode(): void {
  const node = fixtureFetch('active');
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).startsWith('/api/marketplace/seller')) {
      return new Response(JSON.stringify({ error: 'Selling is off on this node', code: 'MarketplaceOff', retryable: false }), { status: 503, headers: { 'Content-Type': 'application/json' } });
    }
    return node(input, init);
  });
}

describe('marketplace Overview', () => {
  afterEach(unmountAll);

  it('shows buying and selling side by side, what needs the operator, and the node\'s marketplace settings', async () => {
    useFixtureNode('active');
    const c = await render(React.createElement(OverviewView));
    await waitForText(c, '1.5236 of 5 TRAC used');
    expect(byTestId(c, 'mkt-overview')?.getAttribute('data-state')).toBe('active');
    expect(byTestId(c, 'mkt-ov-buying')?.textContent).toContain('Paid: 5 TRAC');
    expect(byTestId(c, 'mkt-ov-selling')?.textContent).toContain('0.2513 TRAC served this epoch');
    expect(byTestId(c, 'mkt-ov-selling')?.textContent).toContain('360 recorded on chain. 52 waiting, sent in 20 min.');
    // A model at 95%, a backend that stopped answering, an offer the node could not list.
    expect(byTestId(c, `mkt-ov-need-ceiling-${FIXTURE_IDS.llama8b}`)?.textContent).toContain('llama-3.1-8b-instruct has used 95% of its budget.');
    expect(byTestId(c, `mkt-ov-need-down-${FIXTURE_IDS.mistral24b}`)).toBeTruthy();
    expect(byTestId(c, `mkt-ov-need-listing-${FIXTURE_IDS.qwen7b}`)).toBeTruthy();
    expect(byTestId(c, 'mkt-ov-node')?.textContent).toContain('On, as seller 12');
    expect(c.textContent).not.toContain(MISSING_COPY);
  });

  it('keeps buying on show when selling is off, and offers to start selling', async () => {
    buyingOnlyNode();
    const c = await render(React.createElement(OverviewView));
    await waitForText(c, 'Selling is off on this node.');
    expect(byTestId(c, 'mkt-ov-buying')?.getAttribute('data-state')).toBe('active');
    expect(byTestId(c, 'mkt-ov-selling')?.getAttribute('data-state')).toBe('off');
    expect(c.textContent).toContain('Start selling');
    expect(byTestId(c, 'mkt-error-card')).toBeNull();
  });

  it('says what it could not read instead of guessing, when the subscriptions or the plan fail', async () => {
    const node = fixtureFetch('active');
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/marketplace/subscriptions') return new Response(JSON.stringify({ error: 'upstream timeout', code: 'Error', retryable: true }), { status: 503, headers: { 'Content-Type': 'application/json' } });
      return node(input, init);
    });
    const c = await render(React.createElement(OverviewView));
    await waitUntil(() => !!byTestId(byTestId(c, 'mkt-ov-buying')!, 'mkt-error-card'), 'the read failure');
    expect(c.textContent).not.toContain('has no plan in epoch');
  });

  it('says the marketplace is off when neither side answers', async () => {
    useFixtureNode('off');
    const c = await render(React.createElement(OverviewView));
    await waitForText(c, 'The NS Marketplace is off on this node');
    expect(byTestId(c, 'mkt-overview')?.getAttribute('data-state')).toBe('off');
  });
});

describe('Ask the agent', () => {
  afterEach(async () => {
    await unmountAll();
    useAgentAskStore.setState({ ask: null });
  });

  it('hands the agent panel a question naming the page and the epoch, and opens the panel', async () => {
    useFixtureNode('active');
    useLayoutStore.setState({ rightCollapsed: true });
    const c = await render(plans());
    await waitForText(c, 'Epoch 664: 1.5236 of 5 TRAC used');
    await click(byTestId(c, 'mkt-ask-agent'));
    expect(useAgentAskStore.getState().ask).toEqual({
      text: 'I am on the NS Marketplace page My plan of this node, in epoch 664. Explain what it shows and what I should look at.',
      about: 'My plan',
    });
    expect(useLayoutStore.getState().rightCollapsed).toBe(false);
  });
});

describe('Browse, with a newer node', () => {
  afterEach(async () => {
    await unmountAll();
    useMarketplaceDraftStore.setState({ ask: null });
  });

  it('names sellers, shows how to call a model, and hands a preferred seller to My plan', async () => {
    editedNode('active', (method, url, body) => {
      if (method !== 'GET') return;
      const name = (o: Json) => { o.sellerName = o.seller === FIXTURE_IDS.sellerB ? 'hermes-core' : null; };
      if (url === '/api/marketplace/catalog') for (const s of body.services as Json[]) (s.offers as Json[]).forEach(name);
      if (url.startsWith('/api/marketplace/services/')) {
        (body.offers as Json[]).forEach(name);
        for (const st of body.sellers as Json[]) st.name = st.identityId === FIXTURE_IDS.sellerB ? 'hermes-core' : null;
        body.description = 'General-purpose instruct model for extraction, summaries and tool use.';
        body.tags = ['LLM', 'tools'];
      }
    });
    const c = await render(React.createElement(MarketplaceView));
    await waitForText(c, 'hermes-core #31');
    await click(byTestId(c, `mkt-card-${FIXTURE_IDS.qwen14b}`));
    await waitForText(c, 'Who sells it');
    expect(c.textContent).toContain('General-purpose instruct model for extraction, summaries and tool use.');
    expect(byTestId(c, 'mkt-model-tags')?.textContent).toBe('LLMtools');
    expect(byTestId(c, 'mkt-call-example')?.textContent).toContain('/api/marketplace/v1/chat/completions');
    expect(byTestId(c, 'mkt-call-example')?.textContent).toContain('"model": "urn:dkg:model:qwen2.5-14b-instruct"');
    expect(byTestId(c, `mkt-provider-${FIXTURE_IDS.sellerB}`)?.textContent).toContain('hermes-core #31');
    expect(byTestId(c, `mkt-provider-${FIXTURE_IDS.sellerA}`)?.textContent).toContain('seller 12');
    await waitUntil(() => !!byTestId(c, `mkt-prefer-${FIXTURE_IDS.sellerB}`), 'the Prefer button');
    await click(byTestId(c, `mkt-prefer-${FIXTURE_IDS.sellerB}`));
    expect(useMarketplaceDraftStore.getState().ask).toEqual({ kind: 'prefer', serviceId: FIXTURE_IDS.qwen14b, seller: FIXTURE_IDS.sellerB });
    expect(c.textContent).not.toContain(MISSING_COPY);
  });

  it('opens the plan change on My plan with the preferred seller picked, and saves it only once confirmed', async () => {
    const writes = editedNode('active', () => undefined);
    useMarketplaceDraftStore.getState().askPlans({ kind: 'prefer', serviceId: FIXTURE_IDS.qwen14b, seller: FIXTURE_IDS.sellerB });
    const c = await render(plans());
    await waitUntil(() => !!byTestId(c, `mkt-pin-${FIXTURE_IDS.qwen14b}`), 'the plan change');
    expect((byTestId(c, `mkt-pin-${FIXTURE_IDS.qwen14b}`) as HTMLSelectElement).value).toBe(String(FIXTURE_IDS.sellerB));
    await flush(50);
    expect(writes).toEqual([]);
    await click(byTestId(c, 'mkt-compose-continue'));
    await waitUntil(() => !!byTestId(c, 'mkt-gate-confirm'), 'the confirmation');
    expect(writes).toEqual([]);
    await click(byTestId(c, 'mkt-gate-confirm'));
    await waitUntil(() => writes.some((w) => w.method === 'PUT'), 'the plan save');
    const saved = writes.find((w) => w.method === 'PUT' && w.url === '/api/marketplace/plan')?.body as { services: Array<{ serviceId: string; pinnedSeller?: number }> };
    expect(saved.services.find((x) => x.serviceId === FIXTURE_IDS.qwen14b)?.pinnedSeller).toBe(FIXTURE_IDS.sellerB);
    // Only the plan is saved: a preference changes no running epoch.
    expect(writes.filter((w) => w.method !== 'PUT')).toEqual([]);
  });

  it('waits to open a preference until the plan is read, and opens nothing while the read fails', async () => {
    let fail = true;
    const node = fixtureFetch('active');
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (fail && String(input) === '/api/marketplace/plan') return new Response(JSON.stringify({ error: 'upstream timeout', code: 'Error', retryable: true }), { status: 503, headers: { 'Content-Type': 'application/json' } });
      return node(input, init);
    });
    useMarketplaceDraftStore.getState().askPlans({ kind: 'prefer', serviceId: FIXTURE_IDS.qwen14b, seller: FIXTURE_IDS.sellerB });
    const c = await render(plans());
    await waitForText(c, 'The plan could not be read');
    expect(byTestId(c, 'mkt-composer')).toBeNull();
    expect(useMarketplaceDraftStore.getState().ask).not.toBeNull();
    fail = false;
    await click(byTestId(c, 'mkt-plan-reload'));
    await waitUntil(() => !!byTestId(c, `mkt-pin-${FIXTURE_IDS.qwen14b}`), 'the plan change once the plan is read');
  });
});

describe('My plan tabs', () => {
  afterEach(unmountAll);

  it('keeps a flow in progress on This epoch while Funding is on show', async () => {
    useFixtureNode('active');
    const c = await render(plans());
    await waitForText(c, 'Epoch 664: 1.5236 of 5 TRAC used');
    await click(byTestId(c, `mkt-topup-${FIXTURE_IDS.llama8b}`));
    await waitUntil(() => !!byTestId(c, 'mkt-topup-amount'), 'the top-up form');
    await type(byTestId(c, 'mkt-topup-amount'), '0.7');
    await click(byTestId(c, 'mkt-plans-tab-funding'));
    expect(byTestId(c, 'mkt-treasury')).toBeTruthy();
    expect(byTestId(c, 'mkt-topup-amount')?.closest('[hidden]')).toBeTruthy();
    await click(byTestId(c, 'mkt-plans-tab-epoch'));
    expect((byTestId(c, 'mkt-topup-amount') as HTMLInputElement).value).toBe('0.7');
    expect(byTestId(c, 'mkt-treasury')).toBeNull();
  });
});

describe('My plan, with a newer node', () => {
  afterEach(unmountAll);

  it('takes the budget set aside by failed calls from the node where it reports it', async () => {
    editedNode('active', (method, url, body) => {
      if (method !== 'GET' || url !== '/api/marketplace/subscriptions') return;
      for (const s of body.subscriptions as Json[]) {
        for (const b of s.budgets as Json[]) { b.heldReserved = b.serviceId === FIXTURE_IDS.qwen7b ? '10000000000000000' : '0'; b.heldReservedTrac = b.serviceId === FIXTURE_IDS.qwen7b ? '0.01' : '0.0'; }
      }
    });
    const c = await render(plans());
    await waitForText(c, 'Epoch 664: 1.515 of 5 TRAC used');
    // The node's figure wins over the calls this page can list, and the note gives no count it does not know.
    expect(byTestId(byTestId(c, `mkt-meter-${FIXTURE_IDS.qwen7b}`)!, 'mkt-aside')?.textContent).toMatch(/^0\.01 TRAC of the budget is set aside by calls that failed\./);
    expect(byTestId(byTestId(c, `mkt-meter-${FIXTURE_IDS.qwen14b}`)!, 'mkt-aside')).toBeNull();
  });
});
