// SPDX-License-Identifier: Apache-2.0
/** Which publishes other nodes take over, and what the publishing node says about it. */
import { describe, expect, it } from 'vitest';
import { GRAPH_KA_CONTENT_SCOPE_VERSION, SYSTEM_CONTEXT_GRAPHS, createOperationContext } from '@origintrail-official/dkg-core';
import { acceptsUnscopedPublishGossip, logPublishReach } from '../src/unscoped-publish-gossip.js';

const { AGENTS, ONTOLOGY } = SYSTEM_CONTEXT_GRAPHS;
const chain = { chainId: 'evm:31337' };

describe('acceptsUnscopedPublishGossip', () => {
  it.each([
    ['the ontology', chain, { contextGraphId: ONTOLOGY }, true],
    ['the agent registry', chain, { contextGraphId: AGENTS }, true],
    ['a sub-graph of a system graph', chain, { contextGraphId: ONTOLOGY, subGraphName: 'invoices' }, false],
    ['any other graph', chain, { contextGraphId: 'invoices' }, false],
    ['no graph', chain, {}, false],
    ['any graph on a node without a chain', undefined, { contextGraphId: 'invoices' }, true],
    ['any graph on a node with no chain configured', { chainId: 'none' }, { contextGraphId: 'invoices' }, true],
  ])('%s', (_label, onChain, request, accepted) => {
    expect(acceptsUnscopedPublishGossip(onChain, request)).toBe(accepted);
  });
});

describe('logPublishReach', () => {
  const said = (onChain: { chainId: string } | undefined, contextGraphId: string, contentScopeVersion?: number) => {
    const lines: Array<[string, string]> = [];
    logPublishReach({
      info: (_ctx, message) => { lines.push(['info', message]); },
      warn: (_ctx, message) => { lines.push(['warn', message]); },
    }, createOperationContext('publish'), onChain, contextGraphId, { contentScopeVersion });
    return lines;
  };

  it('names the way to other nodes for a publish to a graph that is not registered', () => {
    expect(said(chain, 'invoices')).toEqual([
      ['warn', expect.stringMatching(/may not receive the publish to "invoices".*not registered on-chain.*Register it.*share/)],
    ]);
  });

  it.each([
    ['a publish to a registered graph', chain, 'invoices', GRAPH_KA_CONTENT_SCOPE_VERSION],
    ['an announcement in a system graph', chain, ONTOLOGY, undefined],
    ['a node without a chain', undefined, 'invoices', undefined],
  ])('%s goes to the peers', (_label, onChain, contextGraphId, version) => {
    expect(said(onChain, contextGraphId, version)).toEqual([['info', 'Local publish complete, broadcasting to peers']]);
  });
});
