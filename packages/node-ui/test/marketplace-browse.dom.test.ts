// @vitest-environment happy-dom
// Browse after testnet: services first, with search, three filters and a sort;
// models and knowledge (a saved query and a program, paid per call) in their
// own sections; the sellers with stake, fee and what they settled; a service's
// page with where each seller's price stands, and what a knowledge service
// runs; a seller's page; and the Playground, opened on a chosen seller.
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MarketplaceView } from '../src/ui/marketplace/views/MarketplaceView.js';
import { FIXTURE_IDS } from '../src/ui/marketplace/api/fixtures.js';
import { QUERY_IRI } from '../src/ui/marketplace/api/fixture-overlays.js';
import { fixtureFetch } from '../src/ui/marketplace/api/fixture-node.js';
import { editedNode, waitUntil } from './helpers/marketplace-nodes.js';
import { useSubpages } from '../src/ui/marketplace/subpages.js';
import { useMarketplaceDraftStore } from '../src/ui/marketplace/draftStore.js';
import { MISSING_COPY, byTestId, click, render, type, unmountAll, useFixtureNode, useNode, waitForText } from './helpers/marketplace-render.js';

const browse = () => React.createElement(MarketplaceView);
const playgroundTab = (c: HTMLElement) => Array.from(c.querySelectorAll('[role="tab"]')).find((t) => t.textContent === 'Playground');
const text = (c: HTMLElement, id: string) => byTestId(c, id)?.textContent ?? '';
const cards = (c: HTMLElement, section: string) => [...(byTestId(c, section)?.querySelectorAll('[data-testid^="mkt-card-"]') ?? [])].map((x) => x.getAttribute('data-testid')!.slice('mkt-card-'.length));
const I = FIXTURE_IDS;

describe('marketplace Browse: services, sellers, service and seller pages', () => {
  afterEach(async () => {
    await unmountAll();
    useSubpages.setState({ browse: 'services' });
    useMarketplaceDraftStore.setState({ play: null });
  });

  it('lists models and knowledge apart, each card with its lowest price, its sellers and what its budget has left', async () => {
    useFixtureNode('active');
    const c = await render(browse());
    await waitForText(c, 'qwen2.5-14b-instruct');
    expect(cards(c, 'mkt-models')).toHaveLength(4);
    expect(cards(c, 'mkt-knowledge')).toEqual([I.savedQuery, I.program]);
    const qwen = text(c, `mkt-card-${I.qwen14b}`);
    expect(qwen).toContain('text · tools · 2 sellers');
    // Tool support is known from a seller's quote: no seller of this one has been quoted yet.
    expect(text(c, `mkt-card-${I.llama8b}`)).toContain('text · tools not known yet · 1 seller');
    expect(text(c, `mkt-card-${I.mistral24b}`)).not.toContain('tools');
    expect(qwen).toContain('from 0.6 µTRAC/tok');
    expect(qwen).toContain('~$0.17/1M');
    expect(qwen).toContain('2.16 TRAC left this epoch');
    expect(byTestId(c, `mkt-add-${I.mistral24b}`)?.textContent).toBe('Add to plan');
    expect(text(c, `mkt-card-${I.savedQuery}`)).toContain('saved query · pharma-drug-interactions · 1 seller');
    expect(text(c, `mkt-card-${I.savedQuery}`)).toContain('0.02 TRAC/call');
    expect(text(c, `mkt-card-${I.program}`)).toContain('from 0.05 TRAC/call');
    expect(text(c, 'mkt-epoch-clock')).toContain('Prices are fixed for the epoch');
    expect(c.textContent).not.toContain(MISSING_COPY);
  });

  it('lists the sellers with their own names and numbers, stake, operator fee and what they settled last epoch', async () => {
    useFixtureNode('active');
    const c = await render(browse());
    await waitForText(c, 'hermes-core #31');
    expect(text(c, 'mkt-sellers')).toContain('Settled in 663');
    const own = text(c, 'mkt-seller-12');
    expect(own).toContain('fixture-core-1 #12');
    expect(own).toContain('this node');
    expect(own).toContain('50,000 TRAC');
    expect(own).toContain('10%');
    expect(own).toContain('1.21 TRAC');
    expect(text(c, 'mkt-seller-31')).toContain('118,000 TRAC');
    expect(text(c, 'mkt-seller-31')).toContain('8%');
    expect(byTestId(c, 'mkt-sellers-partial')).toBeNull();
  });

  it('searches services and sellers, and filters by plan and tools', async () => {
    useFixtureNode('active');
    const c = await render(browse());
    await waitForText(c, 'qwen2.5-14b-instruct');
    await type(byTestId(c, 'mkt-browse-search'), 'hermes');
    expect(byTestId(c, 'mkt-seller-12')).toBeNull();
    expect(byTestId(c, 'mkt-seller-31')).not.toBeNull();
    expect(cards(c, 'mkt-models')).not.toContain(I.mistral24b);
    expect(cards(c, 'mkt-knowledge')).toEqual([I.program]);
    // A graph's name finds both its knowledge services; a service's own name, that one.
    await type(byTestId(c, 'mkt-browse-search'), 'pharma');
    expect(cards(c, 'mkt-models')).toEqual([]);
    expect(cards(c, 'mkt-knowledge')).toEqual([I.savedQuery, I.program]);
    await type(byTestId(c, 'mkt-browse-search'), 'by compound');
    expect(cards(c, 'mkt-knowledge')).toEqual([I.savedQuery]);
    await type(byTestId(c, 'mkt-browse-search'), '');

    // The node cannot check which weights a seller runs, so Browse has no filter for that.
    const chips = [...(byTestId(c, 'mkt-browse-toolbar')?.querySelectorAll('[data-testid^="mkt-filter-"]') ?? [])].map((b) => b.textContent);
    expect(chips).toEqual(['All', 'On my plan', 'Tools']);
    expect(byTestId(c, 'mkt-filter-verified')).toBeNull();
    await click(byTestId(c, 'mkt-filter-tools'));
    expect(byTestId(c, 'mkt-filter-tools')?.getAttribute('aria-pressed')).toBe('true');
    expect(cards(c, 'mkt-models').sort()).toEqual([I.qwen14b, I.qwen7b].sort());
    expect(text(c, 'mkt-knowledge')).toContain('Nothing here matches the search or filter.');
    await click(byTestId(c, 'mkt-filter-plan'));
    expect(cards(c, 'mkt-models')).not.toContain(I.mistral24b);
    expect(cards(c, 'mkt-models')).toContain(I.qwen14b);
    await click(byTestId(c, 'mkt-filter-all'));
    expect(cards(c, 'mkt-models')).toHaveLength(4);
  });

  it('opens a service\'s page with a row per seller and where its price stands, then a seller\'s page', async () => {
    useFixtureNode('active');
    const c = await render(browse());
    await waitForText(c, 'qwen2.5-7b-instruct');
    await click(byTestId(c, `mkt-card-${I.qwen7b}`));
    await waitForText(c, 'next epoch 0.32 µTRAC');
    expect(text(c, 'mkt-crumbs')).toContain('Browse');
    expect(text(c, 'mkt-crumbs')).toContain('qwen2.5-7b-instruct');
    expect(byTestId(c, 'mkt-epoch-clock')).not.toBeNull();
    expect(c.querySelectorAll('[data-testid^="mkt-provider-"]').length).toBe(2);
    expect(text(c, 'mkt-provider-12')).toContain('205 ms from this node');
    expect(text(c, 'mkt-provider-12')).toContain('cheapest of 2');
    expect(text(c, 'mkt-provider-31')).toContain('over the cheapest');
    expect(text(c, 'mkt-provider-31')).toContain('latency: no data yet');
    expect(c.textContent).toContain('Model, text with tool calls, paid per token');
    expect(c.textContent).toContain('your subscription covers this');
    // The mark is an icon, not a character.
    expect(c.querySelector('[data-copy="model.covered"] svg.lucide-check')).toBeTruthy();
    expect(c.textContent).not.toMatch(/[✓✗]/);
    await click(byTestId(c, 'mkt-open-seller-31'));
    await waitForText(c, 'Served value by epoch');
    expect(text(c, 'mkt-storefront')).toContain('hermes-core #31');
    expect(text(c, 'mkt-storefront')).toContain('Stake factor 1.25');
    expect(text(c, 'mkt-store-facts')).toContain('8%');
    expect(text(c, `mkt-store-offer-${I.program}`)).toContain('+20% over the cheapest');
    await click(byTestId(c, 'mkt-crumb-browse'));
    await waitUntil(() => byTestId(c, 'mkt-models') !== null, 'the Browse list');
    expect(byTestId(c, 'mkt-models')).not.toBeNull();
    expect(c.textContent).not.toContain(MISSING_COPY);
  });

  it('names the next epoch\'s price only where it changes', async () => {
    useFixtureNode('active');
    const c = await render(browse());
    await waitForText(c, 'qwen2.5-7b-instruct');
    await click(byTestId(c, `mkt-card-${I.qwen7b}`));
    // Seller 12 moves from 0.3 to 0.32 µTRAC; seller 31 names the same price for the next epoch as for this one.
    await waitForText(c, 'next epoch 0.32 µTRAC');
    expect(text(c, 'mkt-provider-12')).toContain('next epoch 0.32 µTRAC');
    expect(text(c, 'mkt-provider-31')).not.toContain('next epoch');
    // So on a seller's page: seller 31's qwen2.5-14b moves from 0.7 to 0.65, its other offers stay.
    await click(byTestId(c, 'mkt-open-seller-31'));
    await waitForText(c, 'Served value by epoch');
    expect(text(c, `mkt-store-offer-${I.qwen14b}`)).toContain('next epoch 0.65 µTRAC');
    expect(text(c, `mkt-store-offer-${I.qwen7b}`)).not.toContain('next epoch');
    expect(text(c, `mkt-store-offer-${I.llama8b}`)).not.toContain('next epoch');
  });

  it('shows what a knowledge service runs: its graph, its saved query, its inputs and its limits', async () => {
    useFixtureNode('active');
    const c = await render(browse());
    await waitForText(c, 'Interactions by compound');
    await click(byTestId(c, `mkt-card-${I.savedQuery}`));
    await waitForText(c, 'What it runs');
    const def = text(c, 'mkt-service-definition');
    expect(def).toContain('pharma-drug-interactions');
    expect(def).toContain(QUERY_IRI);
    expect(text(c, 'mkt-def-inputs')).toContain('compound (string, required)');
    expect(text(c, 'mkt-def-limits')).toContain('Up to 1,000 rows and 1,024 KB, 30 s per call');
    expect(text(c, 'mkt-service-facts')).toContain('Saved query, paid per call');
    expect(text(c, 'mkt-service-budget')).toContain('Not on your plan');
    await waitForText(c, 'the only seller');
    expect(text(c, 'mkt-provider-12')).toContain('fixture-core-1 #12');
    expect(byTestId(c, 'mkt-add-service')?.textContent).toBe('Add to plan');
    expect(c.textContent).not.toContain(MISSING_COPY);
  });

  it('says when no seller lists a knowledge service, and models still browse as before', async () => {
    // A catalog of models alone: the sample node's answer without its knowledge services.
    editedNode('active', (method, url, body) => {
      if (method === 'GET' && url === '/api/marketplace/catalog') {
        body.services = (body.services as Array<{ call?: unknown; unit?: string }>).filter((s) => !s.call && s.unit !== 'call');
      }
    });
    const c = await render(browse());
    await waitForText(c, 'qwen2.5-14b-instruct');
    expect(text(c, 'mkt-knowledge-none')).toContain('No seller lists a saved query or program this epoch');
    expect(cards(c, 'mkt-knowledge')).toEqual([]);
    expect(cards(c, 'mkt-models')).toHaveLength(4);
    await click(byTestId(c, `mkt-card-${I.qwen14b}`));
    await waitForText(c, 'the cheapest');
    expect(byTestId(c, 'mkt-model-page')?.getAttribute('data-kind')).toBe('model');
    expect(c.textContent).not.toContain(MISSING_COPY);
  });

  it('says when the marketplace is off', async () => {
    useFixtureNode('off');
    const off = await render(browse());
    await waitForText(off, 'The NS Marketplace is off on this node');
    expect(byTestId(off, 'mkt-marketplace')?.getAttribute('data-state')).toBe('off');
  });
});

describe('marketplace Playground', () => {
  afterEach(async () => {
    await unmountAll();
    useSubpages.setState({ browse: 'services' });
    useMarketplaceDraftStore.setState({ play: null });
  });

  it('chats through the gateway with a key of its own and shows what each answer cost', async () => {
    useFixtureNode('active');
    const c = await render(browse());
    await waitForText(c, 'Playground');
    await click(playgroundTab(c));
    await waitForText(c, 'qwen2.5-14b-instruct · 72% left');
    await type(byTestId(c, 'mkt-play-input') as HTMLInputElement, 'What is a knowledge graph?');
    await click(byTestId(c, 'mkt-play-send'));
    await waitForText(c, 'A knowledge graph links facts');
    expect(byTestId(c, 'mkt-served')?.textContent).toBe('via seller 12 · 412 tokens · 0.0002 TRAC · 2.1597 TRAC left in this budget');
    expect(text(c, 'mkt-route')).toContain('Picked fixture-core-1 #12: the cheapest answering under your cap, at 0.6 µTRAC/tok');
    expect(text(c, 'mkt-route')).toContain('skipped hermes-core #31: ranked after the seller picked, at 0.7 µTRAC/tok');
    expect(byTestId(c, 'mkt-play-key')?.textContent).toContain('dkgmk_01234567');
    expect(c.textContent).not.toContain(MISSING_COPY);
  });

  it('calls the seller chosen on a service\'s page, says it was picked because the call named it, then keeps it as the seller in use', async () => {
    const node = useNode('active');
    const c = await render(browse());
    await waitForText(c, 'qwen2.5-7b-instruct');
    await click(byTestId(c, `mkt-card-${I.qwen7b}`));
    await waitForText(c, 'Call this seller');
    await click(byTestId(c, 'mkt-try-31'));
    await waitForText(c, 'qwen2.5-7b-instruct ·');
    expect(byTestId(c, `mkt-chip-${I.qwen7b}`)?.getAttribute('aria-checked')).toBe('true');
    expect((byTestId(c, 'mkt-play-seller') as HTMLSelectElement).value).toBe('31');
    await type(byTestId(c, 'mkt-play-input') as HTMLInputElement, 'hello');
    await click(byTestId(c, 'mkt-play-send'));
    await waitForText(c, 'Picked hermes-core #31: the seller this call named');
    expect(text(c, 'mkt-route')).toContain('skipped fixture-core-1 #12: not the seller this call named');
    expect(byTestId(c, 'mkt-served')?.textContent).toContain('via seller 31');
    const chat = node.writes.find((w) => w.path === '/api/marketplace/v1/chat/completions');
    expect(chat?.body).toMatchObject({ model: I.qwen7b, marketplace: { seller: 31 } });
    // The router keeps calling the seller in use, though another is cheaper.
    await type(byTestId(c, 'mkt-play-seller'), '');
    await type(byTestId(c, 'mkt-play-input') as HTMLInputElement, 'again');
    await click(byTestId(c, 'mkt-play-send'));
    await waitForText(c, 'Picked hermes-core #31: the seller already in use for this service');
    expect(node.writes.filter((w) => w.path === '/api/marketplace/v1/chat/completions')[1]?.body).not.toHaveProperty('marketplace');
  });

  it('lets the router pick each call\'s seller on a node that does not take the seller to call yet, and says so', async () => {
    window.__DKG_MARKETPLACE_FIXTURE__ = false;
    try {
      const node = useNode('active');
      const c = await render(browse());
      await waitForText(c, 'qwen2.5-7b-instruct');
      await click(byTestId(c, `mkt-card-${I.qwen7b}`));
      await waitForText(c, 'Try in Playground');
      // No seller of its own to call: the node would send the call to the seller its router picks.
      expect(byTestId(c, 'mkt-try-31')).toBeNull();
      await click(byTestId(c, 'mkt-try'));
      await waitForText(c, 'qwen2.5-7b-instruct ·');
      const seller = byTestId(c, 'mkt-play-seller') as HTMLSelectElement;
      expect(seller.disabled).toBe(true);
      expect(seller.value).toBe('');
      expect(text(c, 'mkt-play-seller-newer')).toBe('Choosing the seller needs a newer node. This one sends each call to the seller its router picks.');
      await type(byTestId(c, 'mkt-play-input') as HTMLInputElement, 'hello');
      await click(byTestId(c, 'mkt-play-send'));
      await waitUntil(() => byTestId(c, 'mkt-served') !== null, 'the answer');
      const chat = node.writes.find((w) => w.path === '/api/marketplace/v1/chat/completions');
      expect(chat?.body).toMatchObject({ model: I.qwen7b });
      expect(chat?.body).not.toHaveProperty('marketplace');
    } finally {
      window.__DKG_MARKETPLACE_FIXTURE__ = true;
    }
  });

  it('sends the system prompt before the conversation', async () => {
    const node = useNode('active');
    const c = await render(browse());
    await click(playgroundTab(c));
    await waitForText(c, 'qwen2.5-14b-instruct ·');
    await click(byTestId(c, 'mkt-play-system-open'));
    await type(byTestId(c, 'mkt-play-system'), 'Answer in one line.');
    await type(byTestId(c, 'mkt-play-input') as HTMLInputElement, 'hello');
    await click(byTestId(c, 'mkt-play-send'));
    await waitForText(c, 'A knowledge graph links facts');
    const chat = node.writes.find((w) => w.path === '/api/marketplace/v1/chat/completions');
    expect(chat).toBeDefined();
    expect((chat!.body as { messages: unknown[] }).messages).toEqual([{ role: 'system', content: 'Answer in one line.' }, { role: 'user', content: 'hello' }]);
    expect(text(c, 'mkt-play-system-open')).toBe('System prompt set');
  });

  it('stops a call on its way, and says it may still have been served and charged', async () => {
    const fixture = fixtureFetch('active');
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).endsWith('/v1/chat/completions')) return fixture(input, init);
      // The seller takes its time: the call ends only when the page stops it.
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError'))));
    });
    const c = await render(browse());
    await click(playgroundTab(c));
    await waitForText(c, 'qwen2.5-14b-instruct ·');
    await type(byTestId(c, 'mkt-play-input') as HTMLInputElement, 'a long answer, please');
    await click(byTestId(c, 'mkt-play-send'));
    await waitUntil(() => byTestId(c, 'mkt-play-stop') !== null, 'the Stop button');
    expect(byTestId(c, 'mkt-play-send')).toBeNull();
    await click(byTestId(c, 'mkt-play-stop'));
    await waitForText(c, 'Stopped — whether this call was served and charged is not known');
    expect(byTestId(c, 'mkt-error-bubble')?.getAttribute('data-outcome')).toBe('unknown');
    expect(byTestId(c, 'mkt-play-send')).not.toBeNull();
  });

  it('runs a saved query from the query budget: its rows, what the call cost and why that seller', async () => {
    const node = useNode('active', { extras: true });
    const c = await render(browse());
    await click(playgroundTab(c));
    await waitForText(c, 'Interactions by compound ·');
    await click(byTestId(c, `mkt-chip-${I.savedQuery}`));
    expect(byTestId(c, 'mkt-playground')?.getAttribute('data-mode')).toBe('call');
    expect((byTestId(c, 'mkt-call-run') as HTMLButtonElement).disabled).toBe(true);
    await type(byTestId(c, 'mkt-call-param-compound'), 'aspirin');
    await click(byTestId(c, 'mkt-call-run'));
    await waitForText(c, 'warfarin');
    expect(byTestId(c, 'mkt-call-rows')?.querySelectorAll('tbody tr')).toHaveLength(3);
    expect(text(c, 'mkt-call-served')).toBe('via seller 12 · 1 call · 0.02 TRAC · 0.4 TRAC left in this budget');
    // The saved query has one seller: nothing else ranked it first.
    expect(text(c, 'mkt-route')).toContain('Picked fixture-core-1 #12: the only seller left to call, at 0.02 TRAC/call');
    const run = node.writes.find((w) => w.path === '/api/marketplace/v1/calls/run');
    expect(run?.body).toEqual({ service: I.savedQuery, inputs: { compound: 'aspirin' } });
    // A call names its seller as a chat does: in marketplace.seller.
    await type(byTestId(c, 'mkt-play-seller'), '12');
    await click(byTestId(c, 'mkt-call-run'));
    await waitUntil(() => node.writes.filter((w) => w.path === '/api/marketplace/v1/calls/run').length === 2, 'the second call');
    expect(node.writes.filter((w) => w.path === '/api/marketplace/v1/calls/run')[1]?.body).toEqual({ service: I.savedQuery, inputs: { compound: 'aspirin' }, marketplace: { seller: 12 } });
    await waitForText(c, 'Picked fixture-core-1 #12: the seller this call named');
    expect(c.textContent).not.toContain(MISSING_COPY);
  });

  it('offers to add a knowledge service with no budget to the plan when its page asks to try it', async () => {
    useNode('active', { extras: true });
    const c = await render(browse());
    await waitForText(c, 'Interaction risk score');
    await click(byTestId(c, `mkt-card-${I.program}`));
    await waitForText(c, 'Try in Playground');
    await click(byTestId(c, 'mkt-try'));
    await waitForText(c, 'Interaction risk score has no budget this epoch');
    expect(byTestId(c, 'mkt-play-add')?.textContent).toBe('Add to plan');
  });

  it('turns the soft ceiling into the fork: top up, or wait for the next epoch', async () => {
    useFixtureNode('active');
    const c = await render(browse());
    await waitForText(c, 'Playground');
    await click(playgroundTab(c));
    await waitForText(c, 'llama-3.1-8b-instruct');
    await click(byTestId(c, `mkt-chip-${I.llama8b}`));
    await type(byTestId(c, 'mkt-play-input') as HTMLInputElement, 'hello');
    await click(byTestId(c, 'mkt-play-send'));
    await waitForText(c, 'This budget is at its soft ceiling — nothing was charged');
    expect(byTestId(c, 'mkt-fork-topup')).toBeTruthy();
    expect(byTestId(c, 'mkt-fork-ceiling')?.textContent).toContain('or wait for the next epoch, in 15 h');
  });

  it('asks to fund a subscription when none covers this epoch', async () => {
    useFixtureNode('none');
    const c = await render(browse());
    await waitForText(c, 'Playground');
    await click(playgroundTab(c));
    await waitForText(c, 'No subscription funds the playground this epoch');
    expect(byTestId(c, 'mkt-playground')?.getAttribute('data-state')).toBe('no-plan');
  });

  it('shows the admin-needed state when the playground may not make its key', async () => {
    useFixtureNode('viewer');
    const c = await render(browse());
    await waitForText(c, 'Playground');
    await click(playgroundTab(c));
    await waitForText(c, 'qwen2.5-14b-instruct');
    await type(byTestId(c, 'mkt-play-input') as HTMLInputElement, 'hello');
    await click(byTestId(c, 'mkt-play-send'));
    await waitForText(c, 'This needs the node-admin token');
  });
});
