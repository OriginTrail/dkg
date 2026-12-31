// @vitest-environment happy-dom
// Overview: buying and selling side by side under the epoch clock, what needs
// the operator with the action that deals with each, and the node's
// marketplace settings, saved (simulated) without the config file.
import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { OverviewView } from '../src/ui/marketplace/views/OverviewView.js';
import { useMarketplaceDraftStore } from '../src/ui/marketplace/draftStore.js';
import { useSubpages } from '../src/ui/marketplace/subpages.js';
import { FIXTURE_IDS } from '../src/ui/marketplace/api/fixtures.js';
import { MISSING_COPY, byTestId, click, reloadPage, render, type, unmountAll, useNode, waitForText } from './helpers/marketplace-render.js';
import { editedNode } from './helpers/marketplace-nodes.js';

const overview = () => React.createElement(OverviewView);
const text = (c: HTMLElement, id: string) => byTestId(c, id)?.textContent ?? '';

describe('marketplace Overview', () => {
  afterEach(async () => {
    await unmountAll();
    useMarketplaceDraftStore.setState({ ask: null });
    useSubpages.setState({ plans: 'epoch', operate: 'services', browse: 'services' });
  });

  it('shows what this node buys and sells this epoch, under the one epoch clock', async () => {
    useNode('active');
    const c = await render(overview());
    await waitForText(c, 'Epoch 664 funded');
    expect(text(c, 'mkt-epoch-clock')).toContain('Epoch 664 ends in 15 h');
    expect(text(c, 'mkt-epoch-clock')).toContain('Base Sepolia');
    const buying = text(c, 'mkt-ov-buying');
    expect(buying).toContain('5 TRAC paid into the network\'s pool');
    expect(buying).toContain('1.37 TRAC used, 0.155 held, 3.475 left across 3 budgets');
    expect(text(c, 'mkt-ov-next')).toContain('Funded: 5 TRAC from the buyer wallet');
    expect(text(c, 'mkt-ov-renews')).toContain('Each epoch until 670: 25 TRAC still to pay');
    const selling = text(c, 'mkt-ov-selling');
    expect(selling).toContain('4 of 5 services listed');
    expect(selling).toContain('≈ 0.5 TRAC estimated reward this epoch');
    expect(selling).toContain('4% of a 12.5 TRAC pool so far. Operator fee: 10%, about 0.05 TRAC');
    expect(selling).toContain('414 calls for 0.25 TRAC of receipts');
    expect(selling).toContain('360 receipts, 52 waiting');
    expect(c.textContent).not.toContain(MISSING_COPY);
  });

  it('lists what needs the operator, each with its cause and the action that deals with it', async () => {
    useNode('active');
    const c = await render(overview());
    await waitForText(c, 'is at its soft ceiling');
    const needs = byTestId(c, 'mkt-ov-needs')!;
    expect(needs.querySelectorAll('.ds-item')).toHaveLength(3);
    expect(text(c, 'mkt-ov-alert-budget-ceiling')).toContain('llama-3.1-8b-instruct is at its soft ceiling.');
    expect(text(c, 'mkt-ov-alert-offer-unlisted')).toContain('No operational wallet holds the TRAC to publish its offer.');
    expect(text(c, 'mkt-ov-alert-backend-down')).toContain('Nothing is charged for calls it does not serve.');

    await click(byTestId(c, `mkt-ov-fix-ceiling-${FIXTURE_IDS.llama8b}`));
    expect(useMarketplaceDraftStore.getState().ask).toEqual({ kind: 'top-up', serviceId: FIXTURE_IDS.llama8b });
    expect(useSubpages.getState().plans).toBe('epoch');

    await click(byTestId(c, `mkt-ov-fix-unlisted-${FIXTURE_IDS.qwen7b}`));
    expect(useSubpages.getState().operate).toBe('wallets');

    await click(byTestId(c, `mkt-ov-fix-backend-${FIXTURE_IDS.mistral24b}`));
    await waitForText(c, 'Still not answering: checked just now.');
  });

  it('says that gas is missing for an offer when it is, and opens the wallets', async () => {
    editedNode('active', (_method, _url, body) => {
      for (const alert of (body.alerts ?? []) as Array<{ kind: string; facts: Record<string, unknown> }>) if (alert.kind === 'offer-unlisted') alert.facts.problem = 'no-gas';
    });
    const c = await render(overview());
    await waitForText(c, 'No operational wallet has enough gas to publish its offer.');
    expect(text(c, 'mkt-ov-alert-offer-unlisted')).not.toContain('TRAC');
    await click(byTestId(c, `mkt-ov-fix-unlisted-${FIXTURE_IDS.qwen7b}`));
    expect(useSubpages.getState().operate).toBe('wallets');
  });

  it('saves the node\'s settings, saying first what turning buying off stops, and that they apply when the node restarts', async () => {
    const node = useNode('active');
    let c = await render(overview());
    await waitForText(c, 'NeuroSymbolic Marketplace on this node');
    expect(text(c, 'mkt-ov-node-facts')).toContain('On: Core Node, identity 12');
    expect(text(c, 'mkt-ov-node-facts')).toContain('Base Sepolia. Marketplace graph testnet-marketplace: admitted');
    await click(byTestId(c, 'mkt-ov-settings'));
    await click(byTestId(c, 'mkt-settings-buying'));
    expect(text(c, 'mkt-ov-settings-form')).toContain('If you turn buying off, your agents can\'t use marketplace services through this node, and your plan stops renewing.');
    await type(byTestId(c, 'mkt-settings-rate'), '0.3');
    await click(byTestId(c, 'mkt-settings-save'));
    // The node reads its marketplace config when it starts: until it restarts, it runs as before.
    await waitForText(c, 'Saved to the node config. It applies when the node restarts.');
    await waitForText(c, 'Changes saved to this node\'s marketplace config apply when the node restarts.');
    expect(node.writes).toEqual([{ method: 'PUT', path: '/api/marketplace/settings', body: { buying: false, selling: true, tracUsd: 0.3 } }]);
    expect(byTestId(c, 'mkt-overview')?.getAttribute('data-state')).toBe('ok');
    await click(byTestId(c, 'mkt-ov-settings'));
    expect((byTestId(c, 'mkt-settings-buying') as HTMLInputElement).checked).toBe(false);

    node.restart();
    await reloadPage();
    c = await render(overview());
    await waitForText(c, 'The NeuroSymbolic Marketplace is off on this node');
    expect(byTestId(c, 'mkt-overview')?.getAttribute('data-state')).toBe('off');
    expect(text(c, 'mkt-ov-node-facts')).toContain('1 TRAC ≈ $0.3');
    expect(byTestId(c, 'mkt-restart-needed')).toBeNull();
  });

  it('offers a node that never bought a start, and tells an Edge Node it buys but can’t sell', async () => {
    useNode('none');
    let c = await render(overview());
    await waitForText(c, 'Not buying yet');
    expect(byTestId(c, 'mkt-ov-buying')?.getAttribute('data-state')).toBe('none');
    await unmountAll();

    useNode('edge');
    c = await render(overview());
    await waitForText(c, 'This is an Edge Node: it can buy but not sell.');
    expect(byTestId(c, 'mkt-ov-selling')?.getAttribute('data-state')).toBe('edge');
    expect(text(c, 'mkt-ov-node-facts')).toContain("Off: an Edge Node buys but can't sell");
    await click(byTestId(c, 'mkt-ov-settings'));
    expect((byTestId(c, 'mkt-settings-selling') as HTMLInputElement).disabled).toBe(true);
  });
});
