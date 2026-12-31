// SPDX-License-Identifier: Apache-2.0
/** Which graphs take publish gossip in the old format, and what the publishing node says about it. */
import { describe, expect, it, vi } from 'vitest';
import { GRAPH_KA_CONTENT_SCOPE_VERSION, SYSTEM_CONTEXT_GRAPHS } from '@origintrail-official/dkg-core';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { ContextGraphBindingState } from '../src/context-graph-binding-state.js';
import { ContextGraphOnChainIdMethods } from '../src/dkg-agent-cg-on-chain-id.js';
import { acceptsUnscopedPublishGossip, publishReachMessage } from '../src/unscoped-publish-gossip.js';

const { AGENTS, ONTOLOGY } = SYSTEM_CONTEXT_GRAPHS;
const chain = { chainId: 'evm:31337' };
const known = async () => true;
const unknown = async () => false;

describe('acceptsUnscopedPublishGossip', () => {
  it.each([
    ['a graph without a registration', chain, 'invoices', unknown, true],
    ['a graph known to be registered', chain, 'invoices', known, false],
    ['a graph of a handler that keeps no registrations', chain, 'invoices', undefined, true],
    ['the ontology', chain, ONTOLOGY, known, true],
    ['the agent registry', chain, AGENTS, known, true],
    ['any graph on a node without a chain', undefined, 'invoices', known, true],
    ['any graph on a node with no chain configured', { chainId: 'none' }, 'invoices', known, true],
  ])('%s', async (_label, onChain, contextGraphId, isKnownRegistered, accepted) => {
    expect(await acceptsUnscopedPublishGossip(onChain, contextGraphId, isKnownRegistered)).toBe(accepted);
  });

  it('asks about the graph of the message', async () => {
    const isKnownRegistered = vi.fn(unknown);
    await acceptsUnscopedPublishGossip(chain, 'invoices', isKnownRegistered);
    expect(isKnownRegistered.mock.calls).toEqual([['invoices']]);
  });
});

describe('publishReachMessage', () => {
  it('says that this node doesn\'t know of a registration of the graph', () => {
    expect(publishReachMessage('invoices', undefined, {}))
      .toMatch(/^Local publish complete, broadcasting to peers\. This node doesn't know of a registration of "invoices"/);
  });

  it.each([
    ['a graph with a registration', 'invoices', '5', {}],
    ['a graph-scoped publish', 'invoices', undefined, { contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION }],
    ['a system graph', ONTOLOGY, undefined, {}],
  ])('says nothing about it for %s', (_label, contextGraphId, onChainId, result) => {
    expect(publishReachMessage(contextGraphId, onChainId, result)).toBe('Local publish complete, broadcasting to peers');
  });
});

describe('isKnownRegisteredContextGraph', () => {
  const OWNER = '0x1111111111111111111111111111111111111111';
  const OTHER = '0x2222222222222222222222222222222222222222';
  const curators = [`did:dkg:agent:${OWNER}`];

  function ask(row: { onChainId?: string } | undefined, own: { onChainId?: string; registrationStatus?: string; curators: string[] } | Error, owner?: string | null) {
    const read = vi.fn(async () => {
      if (own instanceof Error) throw own;
      return own;
    });
    const node = {
      contextGraphBindingState: new ContextGraphBindingState(),
      subscribedContextGraphs: new Map(row ? [['invoices', row]] : []),
      onChainContextGraphFacts: new Map(owner === undefined ? [] : [['5', { owner }]]),
      getOwnCgMetaFacts: read,
      store: new OxigraphStore(),
    };
    const answer = ContextGraphOnChainIdMethods.prototype.isKnownRegisteredContextGraph.call(node as never, 'invoices');
    return { read, answer };
  }

  it.each([
    ['its own metadata names the id of the row', { onChainId: '5', curators }, undefined],
    ['its own metadata names it, whoever owns the registration', { onChainId: '5', curators }, OTHER],
    ['its own metadata names another id', { onChainId: '6', curators }, OTHER],
    ['its own metadata says registered without an id', { registrationStatus: 'registered', curators }, OTHER],
    ['its curator owns the registration', { curators }, OWNER],
    ['its own metadata names no curator', { curators: [] }, OTHER],
  ])('yes when %s', async (_label, own, owner) => {
    expect(await ask({ onChainId: '5' }, own, owner).answer).toBe(true);
  });

  it.each([
    ['another wallet owns the registration', { curators }, OTHER],
    ['its own metadata says unregistered', { registrationStatus: 'unregistered', curators }, OTHER],
    ['the owner of the registration is not known', { curators }, undefined],
    ['the registration has no owner', { curators }, null],
    ['its own metadata cannot be read', new Error('store busy'), OWNER],
  ])('no when %s', async (_label, own, owner) => {
    expect(await ask({ onChainId: '5' }, own, owner).answer).toBe(false);
  });

  it.each([['no row', undefined], ['a row without an id', {}], ['a row with an invalid id', { onChainId: '0' }]])(
    'no for a graph with %s, without a read',
    async (_label, row) => {
      const { read, answer } = ask(row, { onChainId: '5', curators }, OWNER);
      expect(await answer).toBe(false);
      expect(read).not.toHaveBeenCalled();
    },
  );
});
