// @vitest-environment happy-dom
// Operate: what selling needs (the start-selling checklist), and Services,
// where every row states whether the service is listed and why not, the
// backend's state, its price from epoch to epoch, and the actions that change
// it, each saying what it does before it does it.
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OperateView } from '../src/ui/marketplace/views/OperateView.js';
import { useSubpages } from '../src/ui/marketplace/subpages.js';
import { FIXTURE_IDS } from '../src/ui/marketplace/api/fixtures.js';
import { fixtureFetch } from '../src/ui/marketplace/api/fixture-node.js';
import { MISSING_COPY, byTestId, click, reloadPage, render, type, unmountAll, useFixtureNode, useNode, waitForText } from './helpers/marketplace-render.js';
import { editedNode } from './helpers/marketplace-nodes.js';

const operate = () => React.createElement(OperateView);
const text = (c: HTMLElement, id: string) => byTestId(c, id)?.textContent ?? '';

describe('marketplace Operate: what selling needs', () => {
  afterEach(async () => { await unmountAll(); useSubpages.setState({ operate: 'services' }); });

  it('lists what a Core Node that does not sell yet still needs, each with its state and action', async () => {
    useNode('starting');
    const c = await render(operate());
    await waitForText(c, 'Start selling');
    expect(byTestId(c, 'mkt-operate')?.getAttribute('data-state')).toBe('not-selling');
    expect(byTestId(c, 'mkt-start-selling')?.getAttribute('data-left')).toBe('2');
    expect(text(c, 'mkt-start-selling')).toContain('2 steps left');
    expect(byTestId(c, 'mkt-start-core')?.getAttribute('data-state')).toBe('done');
    expect(text(c, 'mkt-start-stake')).toContain('Stake: 50,000 of 50,000 TRAC minimum');
    expect(byTestId(c, 'mkt-start-trac')?.getAttribute('data-state')).toBe('open');
    expect(text(c, 'mkt-start-trac')).toContain('Listing an offer costs about 0.4 TRAC, and so does extending it. The node pays it from an operational wallet that holds it');
    expect(text(c, 'mkt-start-gas')).toContain('Gas: 0.048 ETH across 2 operational wallets');
    expect(byTestId(c, 'mkt-start-service')?.getAttribute('data-state')).toBe('open');
    // The proof stands apart: needed to land receipts, not to list.
    expect(text(c, 'mkt-start-proof')).toContain('No proof yet in epoch 664');
    expect(text(c, 'mkt-start-proof')).toContain('Not needed to list a service.');
    expect(byTestId(c, 'mkt-operate-tabs')).toBeNull();
    expect(c.textContent).not.toContain(MISSING_COPY);
  });

  it('tells an Edge Node that it can buy but not sell', async () => {
    useNode('edge');
    const c = await render(operate());
    await waitForText(c, 'This is an Edge Node: it can buy, but not sell.');
    expect(byTestId(c, 'mkt-operate')?.getAttribute('data-state')).toBe('edge');
    expect(byTestId(c, 'mkt-start-add')).toBeNull();
  });

  it('folds the checklist for a node that sells, with what is left', async () => {
    useNode('active');
    const c = await render(operate());
    await waitForText(c, '1 step left');
    expect(byTestId(c, 'mkt-start-core')).toBeNull();
    await click(byTestId(c, 'mkt-start-toggle'));
    expect(byTestId(c, 'mkt-start-trac')?.getAttribute('data-state')).toBe('open');
  });

  it('says a node without the start-selling checklist needs a newer version, not that it has no marketplace', async () => {
    const node = fixtureFetch('active');
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => (String(input) === '/api/marketplace/seller/readiness'
      ? Promise.resolve(new Response(JSON.stringify({ error: 'Not found' }), { status: 404 }))
      : node(input, init)));
    const c = await render(operate());
    await waitForText(c, 'This node does not report what selling needs, its services, earnings, settlement or wallets yet: that needs a newer node.');
    expect(byTestId(c, 'mkt-operate')?.getAttribute('data-state')).toBe('older-node');
    expect(c.textContent).not.toContain('isn\'t available on this node');
  });

  it('says what selling needs when the marketplace is off', async () => {
    useFixtureNode('off');
    const c = await render(operate());
    await waitForText(c, 'Selling is off on this node');
    expect(byTestId(c, 'mkt-operate-inactive')).toBeTruthy();
  });
});

describe('marketplace Operate › Services', () => {
  afterEach(async () => { await unmountAll(); useSubpages.setState({ operate: 'services' }); });

  it('states each service\'s listing, the reason it is not listed, its backend and its price against the other sellers', async () => {
    useNode('active');
    const c = await render(operate());
    await waitForText(c, 'qwen2.5-14b-instruct');
    const row = (id: string) => byTestId(c, `mkt-svc-${id}`);
    expect(row(FIXTURE_IDS.qwen14b)?.getAttribute('data-state')).toBe('listed');
    expect(row(FIXTURE_IDS.qwen14b)?.textContent).toContain('Listed until epoch 666');
    expect(text(c, `mkt-svc-price-${FIXTURE_IDS.qwen14b}`)).toBe('0.6 µTRAC/tok, cheapest of 2 sellers, 268 calls from 3 buyers this epoch');
    expect(row(FIXTURE_IDS.qwen7b)?.getAttribute('data-state')).toBe('not-listed');
    expect(row(FIXTURE_IDS.qwen7b)?.textContent).toContain('No operational wallet holds the TRAC to publish this offer. The node tries again at');
    expect(text(c, `mkt-svc-price-${FIXTURE_IDS.qwen7b}`)).toContain('0.3 µTRAC/tok → 0.32 µTRAC/tok from epoch 665');
    expect(row(FIXTURE_IDS.mistral24b)?.getAttribute('data-state')).toBe('paused');
    expect(row(FIXTURE_IDS.mistral24b)?.textContent).toContain('You paused this service, so buyers can\'t use it. Its offer stays listed, and this node still pays TRAC when it needs extending.');
    expect(row(FIXTURE_IDS.mistral24b)?.textContent).toContain('Backend down');
    // Knowledge: a saved query and a program, priced per call.
    expect(row(FIXTURE_IDS.savedQuery)?.textContent).toContain('Saved query');
    expect(text(c, `mkt-svc-price-${FIXTURE_IDS.savedQuery}`)).toBe('0.02 TRAC/call, the only seller, 41 calls from 2 buyers this epoch');
    expect(row(FIXTURE_IDS.program)?.textContent).toContain('Program');
    expect(text(c, `mkt-svc-price-${FIXTURE_IDS.program}`)).toBe('0.05 TRAC/call, cheapest of 2 sellers, 12 calls from 1 buyer this epoch');
    expect(c.textContent).not.toContain(MISSING_COPY);
  });

  it('sets a price from the next epoch on, or for that epoch only, beside the other sellers\' prices', async () => {
    const node = useNode('active');
    const c = await render(operate());
    await waitForText(c, 'qwen2.5-14b-instruct');
    await click(byTestId(c, `mkt-svc-edit-${FIXTURE_IDS.qwen14b}`));
    const editor = byTestId(c, `mkt-svc-editor-${FIXTURE_IDS.qwen14b}`)!;
    expect(editor.textContent).toContain('Also sold by: seller 31 at 0.7 µTRAC/tok.');
    expect(editor.textContent).toContain('From epoch 665 on');
    await type(byTestId(c, 'mkt-editor-price'), '0.55');
    await click(byTestId(c, 'mkt-editor-save'));
    await waitForText(c, 'Saved. qwen2.5-14b-instruct costs 0.55 µTRAC/tok from epoch 665 on.');
    expect(node.writes).toEqual([{ method: 'PUT', path: `/api/marketplace/seller/offerings/${FIXTURE_IDS.qwen14b}/price`, body: { price: '550000000000', standing: true } }]);
    expect(text(c, `mkt-svc-price-${FIXTURE_IDS.qwen14b}`)).toContain('0.6 µTRAC/tok → 0.55 µTRAC/tok from epoch 665');

    await click(byTestId(c, `mkt-svc-edit-${FIXTURE_IDS.savedQuery}`));
    await click(byTestId(c, 'mkt-editor-once')!.querySelector('input'));
    await type(byTestId(c, 'mkt-editor-price'), '0.03');
    await click(byTestId(c, 'mkt-editor-save'));
    await waitForText(c, 'Saved. Interactions by compound costs 0.03 TRAC/call in epoch 665 only.');
    expect(node.writes[1]).toEqual({ method: 'PUT', path: `/api/marketplace/seller/offerings/${FIXTURE_IDS.savedQuery}/price`, body: { price: '30000000000000000', standing: false } });
  });

  it('saves a service\'s settings to the node config, applied when the node restarts, beside a new price', async () => {
    const node = useNode('active');
    let c = await render(operate());
    await waitForText(c, 'qwen2.5-14b-instruct');
    await click(byTestId(c, `mkt-svc-edit-${FIXTURE_IDS.qwen14b}`));
    await type(byTestId(c, 'mkt-editor-capacity'), '8');
    await type(byTestId(c, 'mkt-editor-price'), '0.55');
    await click(byTestId(c, 'mkt-editor-save'));
    await waitForText(c, 'qwen2.5-14b-instruct\'s settings are saved to the node config and apply when the node restarts.');
    expect(text(c, 'mkt-services-notice')).toContain('Saved. qwen2.5-14b-instruct costs 0.55 µTRAC/tok from epoch 665 on.');
    expect(text(c, `mkt-svc-pending-${FIXTURE_IDS.qwen14b}`)).toContain('Saved changes to its settings apply when the node restarts.');
    expect(text(c, `mkt-svc-${FIXTURE_IDS.qwen14b}`)).toContain('up to 4 calls at once');
    expect(node.writes.map((w) => `${w.method} ${w.path}`)).toEqual([`PUT /api/marketplace/seller/offerings/${FIXTURE_IDS.qwen14b}`, `PUT /api/marketplace/seller/offerings/${FIXTURE_IDS.qwen14b}/price`]);
    node.restart();
    await reloadPage();
    c = await render(operate());
    await waitForText(c, 'up to 8 calls at once');
    expect(byTestId(c, `mkt-svc-pending-${FIXTURE_IDS.qwen14b}`)).toBeNull();
  });

  it('says why a listed offer could not be updated or extended, and when the node tries again', async () => {
    editedNode('active', (method, url, body) => {
      if (method !== 'GET' || url !== '/api/marketplace/seller/offerings') return;
      for (const s of body.services as Array<{ serviceId: string; listing: Record<string, unknown> }>) {
        if (s.serviceId === FIXTURE_IDS.qwen14b) Object.assign(s.listing, { problem: 'error', message: 'insufficient funds for gas', retryAt: 1_900_000_000 });
      }
    });
    const c = await render(operate());
    await waitForText(c, 'qwen2.5-14b-instruct');
    const row = byTestId(c, `mkt-svc-${FIXTURE_IDS.qwen14b}`);
    expect(row?.getAttribute('data-state')).toBe('listed');
    expect(row?.textContent).toContain('Listed until epoch 666');
    expect(row?.textContent).toContain('The offer is listed, but the node could not update or extend it yet. The node tries again at');
    expect(row?.textContent).toContain('insufficient funds for gas');
  });

  it('says a model service whose settings state no limit on calls at once has none, not "up to null"', async () => {
    editedNode('active', (method, url, body) => {
      if (method === 'GET' && url === '/api/marketplace/seller/offerings') {
        for (const s of body.services as Array<Record<string, unknown>>) if (s.serviceId === FIXTURE_IDS.qwen14b) s.capacity = null;
      }
    });
    const c = await render(operate());
    await waitForText(c, 'qwen2.5-14b-instruct');
    const line = text(c, `mkt-svc-${FIXTURE_IDS.qwen14b}`);
    expect(line).toContain('no set limit on calls at once');
    expect(line).not.toContain('null');
    // A service with a stated limit still says it.
    expect(text(c, `mkt-svc-${FIXTURE_IDS.qwen7b}`)).toContain('up to 4 calls at once');
  });

  it('edits a model service whose settings state no limit on calls at once, and keeps it without one', async () => {
    const writes = editedNode('active', (method, url, body) => {
      if (method === 'GET' && url === '/api/marketplace/seller/offerings') {
        for (const s of body.services as Array<Record<string, unknown>>) if (s.serviceId === FIXTURE_IDS.qwen14b) s.capacity = null;
      }
    });
    const c = await render(operate());
    await waitForText(c, 'qwen2.5-14b-instruct');
    await click(byTestId(c, `mkt-svc-edit-${FIXTURE_IDS.qwen14b}`));
    const field = byTestId(c, 'mkt-editor-capacity') as HTMLInputElement;
    expect(field.value).toBe('');
    expect(field.placeholder).toBe('No set limit');
    expect(field.getAttribute('aria-invalid')).toBe('false');
    await type(byTestId(c, 'mkt-editor-price'), '0.55');
    await click(byTestId(c, 'mkt-editor-tools'));
    await click(byTestId(c, 'mkt-editor-save'));
    await waitForText(c, 'Saved. qwen2.5-14b-instruct costs 0.55 µTRAC/tok from epoch 665 on.');
    // The settings it saves name the tools alone, so the service stays without a limit.
    expect(writes.map((w) => `${w.method} ${w.url}`)).toEqual([`PUT /api/marketplace/seller/offerings/${FIXTURE_IDS.qwen14b}`, `PUT /api/marketplace/seller/offerings/${FIXTURE_IDS.qwen14b}/price`]);
    expect(writes.map((w) => w.body)).toEqual([{ tools: false }, { price: '550000000000', standing: true }]);

    await click(byTestId(c, `mkt-svc-offer-${FIXTURE_IDS.qwen14b}`));
    const offer = text(c, `mkt-svc-offerview-${FIXTURE_IDS.qwen14b}`);
    expect(offer).toContain('Calls at onceNo set limit');
    expect(offer).not.toContain('null');
    expect(c.textContent).not.toContain(MISSING_COPY);
  });

  it('says other sellers\' prices are not known while the node does not buy, which is where it reads them', async () => {
    editedNode('active', (method, url, body) => {
      if (method === 'GET' && url === '/api/marketplace/seller/offerings') for (const s of body.services as Array<Record<string, unknown>>) s.others = null;
    });
    const c = await render(operate());
    await waitForText(c, 'qwen2.5-14b-instruct');
    expect(text(c, `mkt-svc-price-${FIXTURE_IDS.qwen14b}`)).toContain('other sellers\' prices not known while buying is off');
  });

  it('says a price holds for the next epoch only when the node answers without a standing price', async () => {
    // A node that predates standing prices ignores the field and answers without it.
    const writes = editedNode('active', (method, url, body) => { if (method === 'PUT' && url.endsWith('/price')) delete body.standing; });
    const c = await render(operate());
    await waitForText(c, 'qwen2.5-14b-instruct');
    await click(byTestId(c, `mkt-svc-edit-${FIXTURE_IDS.qwen14b}`));
    await type(byTestId(c, 'mkt-editor-price'), '0.55');
    await click(byTestId(c, 'mkt-editor-save'));
    await waitForText(c, 'Saved. qwen2.5-14b-instruct costs 0.55 µTRAC/tok in epoch 665. This node keeps no standing price yet');
    expect(writes.map((w) => w.body)).toEqual([{ price: '550000000000', standing: true }]);
  });

  it('says what pausing and withdrawing do before they are done, and sends nothing until confirmed', async () => {
    const node = useNode('active');
    const c = await render(operate());
    await waitForText(c, 'qwen2.5-14b-instruct');
    await click(byTestId(c, `mkt-svc-pause-${FIXTURE_IDS.qwen14b}`));
    expect(text(c, `mkt-svc-pause-${FIXTURE_IDS.qwen14b}-confirm`)).toContain('While qwen2.5-14b-instruct is paused, buyers see it as unavailable and can\'t use it.');
    expect(node.writes).toEqual([]);
    await click(byTestId(c, `mkt-svc-pause-${FIXTURE_IDS.qwen14b}-yes`));
    await waitForText(c, 'this node still pays TRAC when it needs extending');
    expect(byTestId(c, `mkt-svc-${FIXTURE_IDS.qwen14b}`)?.getAttribute('data-state')).toBe('paused');

    await click(byTestId(c, `mkt-svc-withdraw-${FIXTURE_IDS.mistral24b}`));
    expect(text(c, `mkt-svc-withdraw-${FIXTURE_IDS.mistral24b}-confirm`)).toContain('Withdrawing mistral-small-24b-instruct takes its offer off the marketplace');
    await click(byTestId(c, `mkt-svc-withdraw-${FIXTURE_IDS.mistral24b}-yes`));
    await waitForText(c, 'You withdrew mistral-small-24b-instruct');
    expect(byTestId(c, `mkt-svc-${FIXTURE_IDS.mistral24b}`)?.getAttribute('data-state')).toBe('withdrawn');
    expect(node.writes.map((w) => `${w.method} ${w.path}`)).toEqual([
      `POST /api/marketplace/seller/offerings/${FIXTURE_IDS.qwen14b}/pause`,
      `POST /api/marketplace/seller/offerings/${FIXTURE_IDS.mistral24b}/withdraw`,
    ]);
  });

  it('opens the wallets from a service that needs TRAC, and shows a listed offer', async () => {
    useNode('active');
    const c = await render(operate());
    await waitForText(c, 'qwen2.5-14b-instruct');
    await click(byTestId(c, `mkt-svc-offer-${FIXTURE_IDS.qwen14b}`));
    expect(text(c, `mkt-svc-offerview-${FIXTURE_IDS.qwen14b}`)).toContain('Until epoch 666');
    await click(byTestId(c, `mkt-svc-addtrac-${FIXTURE_IDS.qwen7b}`));
    expect(useSubpages.getState().operate).toBe('wallets');
  });

  it('says that gas is missing when it is, without the button that adds TRAC', async () => {
    editedNode('active', (_method, url, body) => {
      if (url !== '/api/marketplace/seller/offerings') return;
      for (const { listing } of body.services as Array<{ listing: { problem?: string } | null }>) if (listing?.problem === 'no-trac') listing.problem = 'no-gas';
    });
    const c = await render(operate());
    await waitForText(c, 'No operational wallet has enough gas to publish this offer.');
    expect(text(c, `mkt-svc-${FIXTURE_IDS.qwen7b}`)).toContain('The node tries again at');
    expect(c.textContent).not.toContain('holds the TRAC to publish');
    expect(byTestId(c, `mkt-svc-addtrac-${FIXTURE_IDS.qwen7b}`)).toBeNull();
    expect(byTestId(c, `mkt-svc-publish-${FIXTURE_IDS.qwen7b}`)).not.toBeNull();
  });
});
