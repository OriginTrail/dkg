// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';
import { BlazegraphStore } from '../src/adapters/blazegraph.js';
import { OxigraphStore } from '../src/adapters/oxigraph.js';
import { GraphSetIndexStore } from '../src/graph-set-index-store.js';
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

  it('lists members through a cold Oxigraph index without loading unrelated graphs', async () => {
    const raw = new OxigraphStore();
    const index = new GraphSetIndexStore(raw);
    try {
      const sibling = member.replace(fixture.root, `${fixture.root}-sibling`);
      await raw.insert([member, sibling].map(graph => ({
        graph, subject: 'urn:s', predicate: 'urn:p', object: 'urn:o',
      })));
      const query = vi.spyOn(raw, 'query');
      const full = vi.spyOn(raw, 'listGraphs').mockRejectedValue(new Error('catalog too large'));
      expect((await list(index)).listed).toEqual([member]);
      expect(full).not.toHaveBeenCalled();
      expect(query).toHaveBeenCalledTimes(1);
      // The backend must omit the sibling before local membership filtering.
      const result = await query.mock.results[0]!.value;
      expect(result).toMatchObject({ type: 'bindings', bindings: [{ g: member }] });
    } finally {
      await index.close();
    }
  });

  it.each([
    { backend: 'blazegraph', enabled: true, override: undefined, method: 'query' },
    { backend: 'oxigraph', enabled: true, override: undefined, method: 'query' },
    { backend: 'blazegraph', enabled: false, override: undefined, method: 'query' },
    { backend: 'oxigraph', enabled: false, override: undefined, method: 'query' },
    { backend: 'native', enabled: true, override: undefined, method: 'query' },
    { backend: 'native', enabled: false, override: undefined, method: 'inventory' },
    { backend: 'legacy', enabled: false, override: undefined, method: 'inventory' },
    { backend: 'blazegraph', enabled: true, override: 'prefix', method: 'inventory' },
    { backend: 'native', enabled: false, override: 'catalog', method: 'query' },
  ] as const)('uses $method for $backend with index=$enabled and override=$override', async ({ backend, enabled, override, method }) => {
    const raw = backend === 'blazegraph' ? new BlazegraphStore('http://blazegraph.invalid/sparql') : new OxigraphStore();
    if (backend === 'native' || backend === 'legacy') {
      Object.assign(raw, { listGraphsByPrefix: vi.fn(async () => []) });
      if (backend === 'native') Object.assign(raw, { graphPrefixReadScope: 'prefix' });
    }
    const index = new GraphSetIndexStore(raw, { enabled });
    const innerQuery = vi.spyOn(index, 'query');
    const innerInventory = vi.spyOn(index, 'readGraphInventory');
    const outer = guardReadGraphPartition(index);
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
      expect(innerInventory).not.toHaveBeenCalled();
    } finally {
      await index.close();
    }
  });
});
