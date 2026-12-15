// @vitest-environment happy-dom
// Add a service in six steps, without the config file: a model behind its
// API, or a saved query or approved Graph Computer program of a graph this
// node may sell. What is saved is the node's own settings shape; a pasted
// backend key goes with the test call, which keeps nothing, and with the
// listing, which keeps it; a query the node may not sell says why; and listing
// the first service is what starts selling.
import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { OperateView } from '../src/ui/marketplace/views/OperateView.js';
import { useSubpages } from '../src/ui/marketplace/subpages.js';
import { FIXTURE_IDS } from '../src/ui/marketplace/api/fixtures.js';
import { MISSING_COPY, byTestId, click, reloadPage, render, type, unmountAll, useNode, waitForText } from './helpers/marketplace-render.js';

const operate = () => React.createElement(OperateView);
const text = (c: HTMLElement, id: string) => byTestId(c, id)?.textContent ?? '';
const next = async (c: HTMLElement) => { await click(byTestId(c, 'mkt-add-next')); };
const radio = (c: HTMLElement, id: string) => click(byTestId(c, id)!.querySelector('input'));
const QUERY = 'urn:dkg:profile:pharma-drug-interactions:query:compounds-by-class';

describe('marketplace Operate › Add a service', () => {
  afterEach(async () => { await unmountAll(); useSubpages.setState({ operate: 'services' }); });

  it('adds a model in six steps and saves it as the node\'s settings take it, testing the backend with its key', async () => {
    const node = useNode('active');
    const c = await render(operate());
    await waitForText(c, 'qwen2.5-14b-instruct');
    await click(byTestId(c, 'mkt-services-add'));
    expect(byTestId(c, 'mkt-add-next')?.hasAttribute('disabled')).toBe(true);
    await type(byTestId(c, 'mkt-add-url'), 'http://gpu-3.local:8000/v1');
    await type(byTestId(c, 'mkt-add-backendmodel'), 'qwen2.5-32b-instruct');
    await type(byTestId(c, 'mkt-add-urn'), 'urn:dkg:model:qwen2.5-32b-instruct');
    await type(byTestId(c, 'mkt-add-key'), 'sk-test-only');
    await next(c);
    expect(byTestId(c, 'mkt-add-next')?.hasAttribute('disabled')).toBe(true);
    await click(byTestId(c, 'mkt-add-test-run'));
    await waitForText(c, 'Answered in 412 ms: 38 tokens');
    await next(c);
    await radio(c, 'mkt-add-prov-upstream-claimed');
    await next(c);
    await type(byTestId(c, 'mkt-add-price-input'), '0.5');
    expect(text(c, 'mkt-add-price')).toContain('From epoch 665 on');
    await next(c);
    expect(text(c, 'mkt-add-preview')).toContain('qwen2.5-32b-instruct');
    expect(text(c, 'mkt-add-preview')).toContain('from 0.5 µTRAC/tok');
    await next(c);
    expect(text(c, 'mkt-add-list')).toContain('List qwen2.5-32b-instruct from epoch 665');
    expect(text(c, 'mkt-add-short')).toContain('No operational wallet holds the 0.4 TRAC an offer costs: the best-funded holds 0.1 TRAC.');
    await click(byTestId(c, 'mkt-add-list-cta'));
    await waitForText(c, 'Saved to the node config. qwen2.5-32b-instruct is served, and listed from epoch 665, once the node restarts.');
    expect(text(c, 'mkt-services')).toContain('Starts after a restart');

    const [test, add] = node.writes;
    expect(test!.path).toBe('/api/marketplace/seller/offerings/test');
    // A backend that needs its key answers a test call only with it.
    expect(test!.body).toMatchObject({ setup: { kind: 'model', backendKey: 'sk-test-only' } });
    expect(add).toEqual({
      method: 'POST', path: '/api/marketplace/seller/offerings',
      body: {
        fromEpoch: 665,
        setup: {
          kind: 'model', backendKey: 'sk-test-only',
          config: { model: 'urn:dkg:model:qwen2.5-32b-instruct', pricePerUnit: '500000000000', capacity: 4, provenance: 'upstream-claimed', tools: true, backend: { kind: 'openai', baseUrl: 'http://gpu-3.local:8000/v1', model: 'qwen2.5-32b-instruct' } },
        },
      },
    });
    expect(c.textContent).not.toContain('sk-test-only');
    expect(c.textContent).not.toContain(MISSING_COPY);
  });

  it('asks for another test call when the backend key changes after one passed', async () => {
    const node = useNode('active');
    const c = await render(operate());
    await waitForText(c, 'qwen2.5-14b-instruct');
    await click(byTestId(c, 'mkt-services-add'));
    await type(byTestId(c, 'mkt-add-url'), 'http://gpu-3.local:8000/v1');
    await type(byTestId(c, 'mkt-add-backendmodel'), 'qwen2.5-32b-instruct');
    await type(byTestId(c, 'mkt-add-urn'), 'urn:dkg:model:qwen2.5-32b-instruct');
    await type(byTestId(c, 'mkt-add-key'), 'sk-test-only');
    await next(c);
    await click(byTestId(c, 'mkt-add-test-run'));
    await waitForText(c, 'Answered in 412 ms: 38 tokens');
    expect(byTestId(c, 'mkt-add-next')?.hasAttribute('disabled')).toBe(false);
    // Back on Connect, another key replaces the one tested: the test that passed says nothing of it.
    await click(byTestId(c, 'mkt-add-back'));
    await type(byTestId(c, 'mkt-add-key'), 'sk-another-key');
    await next(c);
    expect(byTestId(c, 'mkt-add-test-result')).toBeNull();
    expect(byTestId(c, 'mkt-add-next')?.hasAttribute('disabled')).toBe(true);
    await click(byTestId(c, 'mkt-add-test-run'));
    await waitForText(c, 'Answered in 412 ms: 38 tokens');
    expect(byTestId(c, 'mkt-add-next')?.hasAttribute('disabled')).toBe(false);
    const tests = node.writes.filter((w) => w.path === '/api/marketplace/seller/offerings/test');
    expect(tests.map((w) => (w.body as { setup: { backendKey?: string } }).setup.backendKey)).toEqual(['sk-test-only', 'sk-another-key']);
  });

  it('sells a saved query per call, says why the others can\'t be sold, and saves the settings a call service takes', async () => {
    const node = useNode('active');
    const c = await render(operate());
    await waitForText(c, 'qwen2.5-14b-instruct');
    await click(byTestId(c, 'mkt-services-add'));
    await radio(c, 'mkt-add-kind-catalog-query');
    await type(byTestId(c, 'mkt-add-graph'), 'pharma-drug-interactions');
    const pick = (iri: string) => byTestId(c, `mkt-add-pick-${iri}`)!;
    expect(pick('urn:dkg:profile:pharma-drug-interactions:query:interactions-by-compound').textContent).toContain('This node sells it already.');
    expect(pick('urn:dkg:profile:pharma-drug-interactions:query:trial-summary').textContent).toContain('it does not return rows');
    expect(pick('urn:dkg:profile:pharma-drug-interactions:query:draft-notes').textContent).toContain('it does not run on Verifiable Memory');
    expect(pick(QUERY).getAttribute('data-sellable')).toBe('true');
    await click(pick(QUERY).querySelector('input'));
    await next(c);
    await type(byTestId(c, 'mkt-add-input-class'), 'anticoagulant');
    await click(byTestId(c, 'mkt-add-test-run'));
    await waitForText(c, 'Answered in 85 ms: 3 rows, 612 bytes');
    await next(c);
    expect(text(c, 'mkt-add-describe')).toContain('A saved query\'s name, description and parameters are part of what is sold.');
    await type(byTestId(c, 'mkt-add-timeout'), '20');
    await next(c);
    await type(byTestId(c, 'mkt-add-price-input'), '0.015');
    await next(c);
    expect(text(c, 'mkt-add-preview')).toContain('Saved query · pharma-drug-interactions · 1 seller');
    await next(c);
    await click(byTestId(c, 'mkt-add-list-cta'));
    await waitForText(c, 'Saved to the node config. Compounds by class is served, and listed from epoch 665, once the node restarts.');
    expect(node.writes[0]!.body).toMatchObject({ inputs: { class: 'anticoagulant' } });
    expect(node.writes[1]!.body).toEqual({
      fromEpoch: 665,
      setup: { kind: 'catalog-query', config: { kind: 'catalog-query', contextGraphId: 'pharma-drug-interactions', query: QUERY, pricePerUnit: '15000000000000000', capacity: 2, timeoutMs: 20_000, maxResultBytes: 1_048_576, maxRows: 1_000 } },
    });
  });

  it('sells an approved program as the node\'s own identity, with no rows limit', async () => {
    const node = useNode('active');
    const c = await render(operate());
    await waitForText(c, 'qwen2.5-14b-instruct');
    await click(byTestId(c, 'mkt-services-add'));
    await radio(c, 'mkt-add-kind-graph-operation');
    await type(byTestId(c, 'mkt-add-graph'), 'pharma-drug-interactions');
    const batch = 'urn:dkg:operation:pharma-drug-interactions:batch-screen';
    await click(byTestId(c, `mkt-add-pick-${batch}`)!.querySelector('input'));
    expect((byTestId(c, 'mkt-add-invokeas') as HTMLSelectElement).value).toBe(FIXTURE_IDS.nodeWallet);
    await next(c);
    await type(byTestId(c, 'mkt-add-program-inputs'), '[["aspirin","warfarin"]]');
    await click(byTestId(c, 'mkt-add-test-run'));
    await waitForText(c, 'Answered in 1,840 ms: 26 bytes');
    await next(c);
    expect(byTestId(c, 'mkt-add-rows')).toBeNull();
    await next(c);
    await type(byTestId(c, 'mkt-add-price-input'), '0.05');
    await next(c);
    await next(c);
    await click(byTestId(c, 'mkt-add-list-cta'));
    await waitForText(c, 'Saved to the node config. Batch screen is served, and listed from epoch 665, once the node restarts.');
    expect(node.writes[1]!.body).toEqual({
      fromEpoch: 665,
      setup: { kind: 'graph-operation', config: { kind: 'graph-operation', contextGraphId: 'pharma-drug-interactions', operationIri: batch, invokeAs: FIXTURE_IDS.nodeWallet, pricePerUnit: '50000000000000000', capacity: 2, timeoutMs: 40_000, maxResultBytes: 1_048_576 } },
    });
  });

  it('starts selling on a Core node with its first service, once the node restarts', async () => {
    const node = useNode('starting');
    const c = await render(operate());
    await waitForText(c, '2 steps left');
    await click(byTestId(c, 'mkt-start-add'));
    await radio(c, 'mkt-add-kind-catalog-query');
    await type(byTestId(c, 'mkt-add-graph'), 'pharma-drug-interactions');
    await click(byTestId(c, `mkt-add-pick-${QUERY}`)!.querySelector('input'));
    await next(c);
    await click(byTestId(c, 'mkt-add-test-run'));
    await waitForText(c, 'Answered in 85 ms');
    await next(c);
    await next(c);
    await type(byTestId(c, 'mkt-add-price-input'), '0.01');
    await next(c);
    await next(c);
    await click(byTestId(c, 'mkt-add-list-cta'));
    // Saved to the node config: selling starts once the node restarts.
    await waitForText(c, 'Changes saved to this node\'s marketplace config apply when the node restarts.');
    expect(byTestId(c, 'mkt-operate')?.getAttribute('data-state')).toBe('not-selling');
    expect(byTestId(c, 'mkt-start-service')?.getAttribute('data-state')).toBe('done');
    node.restart();
    await reloadPage();
    const after = await render(operate());
    await waitForText(after, 'Compounds by class');
    expect(byTestId(after, 'mkt-operate')?.getAttribute('data-state')).toBe('active');
    expect(byTestId(after, 'mkt-operate-tabs')).not.toBeNull();
  });
});
