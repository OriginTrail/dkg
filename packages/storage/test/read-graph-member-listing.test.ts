// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';
import { BlazegraphStore } from '../src/adapters/blazegraph.js';
import { OxigraphStore } from '../src/adapters/oxigraph.js';
import { guardReadGraphPartition } from '../src/read-graph-partition-store.js';
import { listReadGraphMemberGraphs } from '../src/read-graph/member-listing.js';
import { memberGraphListingQuery } from '../src/read-graph/member-listing-query.js';
import { readGraphMembership } from '../src/read-graph/membership.js';
import type { TripleStore } from '../src/triple-store.js';
import { IDENTITY } from './helpers/read-graph-builder-qualification.js';
import { AGENT, layerFixture } from './helpers/read-graph-layer-conformance.js';

const fixture = layerFixture('inventory-routing');
const membership = readGraphMembership(fixture.keys[0]!, fixture.registry, IDENTITY);
const member = `${fixture.root}/_verifiable_memory/${AGENT}/r10`;
const list = (store: TripleStore) => listReadGraphMemberGraphs(store, fixture.readGraphs.wholeVm, membership, {});

describe('read-graph member listing', () => {
  it.each([false, true])('scopes the Blazegraph query to this context even if inventory is too large (wrapped=%s)', async wrapped => {
    const backend = new BlazegraphStore('http://blazegraph.invalid/sparql');
    const inventory = vi.spyOn(backend, 'readGraphInventory').mockRejectedValue(new Error('too large'));
    const query = vi.spyOn(backend, 'query').mockResolvedValue({ type: 'bindings', bindings: [{ g: member }] });
    const store = wrapped ? guardReadGraphPartition(backend) : backend;
    expect(store.readGraphInventory).toBeDefined();
    expect((await list(store)).listed).toEqual([member]);
    expect(inventory).not.toHaveBeenCalled();
    expect(query.mock.calls.map(([sparql]) => sparql)).toEqual([memberGraphListingQuery(backend, fixture.root)]);
  });

  it.each([
    { inner: 'catalog', override: undefined, method: 'query' },
    { inner: 'prefix', override: undefined, method: 'inventory' },
    { inner: 'catalog', override: 'prefix', method: 'inventory' },
    { inner: 'prefix', override: 'catalog', method: 'query' },
  ] as const)('uses $method for inner=$inner and override=$override', async ({ inner, override, method }) => {
    const backend = Object.assign(new OxigraphStore(), {
      graphPrefixReadScope: inner,
      readGraphInventory: vi.fn(async () => ({ graphs: [], materializedBytes: 2 })),
    });
    const innerQuery = vi.spyOn(backend, 'query');
    const outer = guardReadGraphPartition(backend);
    if (override) Object.assign(outer, { graphPrefixReadScope: override });
    const inventory = vi.spyOn(outer, 'readGraphInventory').mockResolvedValue({
      graphs: [member], materializedBytes: Buffer.byteLength(JSON.stringify([member])),
    });
    const query = vi.spyOn(outer, 'query').mockResolvedValue({ type: 'bindings', bindings: [{ g: member }] });
    try {
      expect((await list(outer)).listed).toEqual([member]);
      if (method === 'query') {
        expect(query.mock.calls.map(([sparql]) => sparql)).toEqual([memberGraphListingQuery(outer, fixture.root)]);
        expect(inventory).not.toHaveBeenCalled();
      } else {
        expect(query).not.toHaveBeenCalled();
        expect(inventory).toHaveBeenCalled();
      }
      expect(innerQuery).not.toHaveBeenCalled();
      expect(backend.readGraphInventory).not.toHaveBeenCalled();
    } finally {
      await backend.close();
    }
  });
});
