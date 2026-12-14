// SPDX-License-Identifier: Apache-2.0
import { expect, it, vi } from 'vitest';
import { MemoryLayer, readGraphIri, readGraphStateGraphIri, readScope } from '@origintrail-official/dkg-core';
import {
  createManagedOxigraphSparqlStoreV1, GraphSetIndexStore, ReadGraphStore, readGraphBackendRuntime,
  READ_GRAPH_STATE_PREDICATES, CURRENT_READ_GRAPH_VERSIONS, readGraphStateReset, readStoredReadGraphSnapshot,
} from '../src/index.js';
import { startOxigraphSparqlEndpoint } from './helpers/oxigraph-sparql-endpoint.js';

async function fixture() {
  const endpoint = await startOxigraphSparqlEndpoint();
  let now = 100;
  const raw = createManagedOxigraphSparqlStoreV1({ ...endpoint, now: () => now });
  const other = createManagedOxigraphSparqlStoreV1(endpoint);
  const writer = new ReadGraphStore(other, readGraphBackendRuntime(undefined), 'sparql-http');
  const reader = new ReadGraphStore(raw, readGraphBackendRuntime(undefined), 'sparql-http');
  const id = 'external-catalog';
  const readGraph = readGraphIri({ scope: readScope(id), layer: MemoryLayer.VerifiableMemory });
  const row = { readGraph, state: 'ready' as const, generation: 7, ...CURRENT_READ_GRAPH_VERSIONS };
  await other.update(readGraphStateReset(row));
  writer.runtime.mirror.set(row); reader.runtime.mirror.set(row);
  const index = new GraphSetIndexStore(raw, { revalidateMs: 1000, now: () => now });
  const graph = (n: number) => `did:dkg:context-graph:${id}/_verifiable_memory/0xaa/${n}`;
  const add = (n: number) => writer.insert([{ graph: graph(n), subject: `urn:s:${n}`, predicate: 'urn:p', object: '"v"' }]);
  const inventory = async () => {
    const stored = await readStoredReadGraphSnapshot(readGraph, sparql => raw.query(sparql));
    return index.listGraphs({ graphInventoryRevision: { key: readGraph, revision: JSON.stringify(stored!.row!.memberRevision) } });
  };
  return { raw, other, writer, reader, index, readGraph, row, graph, add, inventory,
    advance: () => { now += 1001; },
    close: async () => { vi.restoreAllMocks(); await raw.close(); await other.close(); await endpoint.close(); },
  };
}

it('keeps the ordinary adapter cache coherent after validating new membership', async () => {
  const f = await fixture();
  try {
    await f.add(1); await f.index.listGraphs(); await f.inventory();
    await f.add(2); expect(await f.inventory()).toContain(f.graph(2));
    f.advance(); expect(await f.index.listGraphs()).toContain(f.graph(2));
    expect(await f.inventory()).toContain(f.graph(2));
    const list = vi.spyOn(f.raw, 'listGraphs');
    expect(await f.inventory()).toContain(f.graph(2));
    expect(list).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

it('adopts an independent ready generation but preserves process-local dirty fences and lifecycle-only mirrors', async () => {
  const f = await fixture();
  try {
    await f.other.update(readGraphStateReset({ ...f.row, generation: 8 }));
    await f.reader.refreshReadyState(f.readGraph);
    expect(f.reader.runtime.mirror.get(f.readGraph)).toMatchObject({ generation: 8, state: 'ready' });
    expect(f.reader.runtime.mirror.get(f.readGraph)).not.toHaveProperty('memberRevision');
    f.reader.runtime.mirror.set({ ...f.row, generation: 9, state: 'dirty' });
    await f.other.update(readGraphStateReset({ ...f.row, generation: 10 }));
    await f.reader.refreshReadyState(f.readGraph);
    expect(f.reader.runtime.mirror.get(f.readGraph)).toMatchObject({ generation: 9, state: 'dirty' });
  } finally { await f.close(); }
});

it.each(['damaged', 'unsupported version', 'non-bindings'] as const)('does not adopt %s stored readiness', async kind => {
  const f = await fixture();
  try {
    if (kind === 'non-bindings') vi.spyOn(f.raw, 'query').mockResolvedValue({ type: 'boolean', value: true });
    else {
      await f.other.update(readGraphStateReset({ ...f.row, generation: 8, builderVersion: kind === 'unsupported version' ? 999 : f.row.builderVersion }));
      if (kind === 'damaged') await f.other.insert([{
        graph: readGraphStateGraphIri('external-catalog'), subject: f.readGraph,
        predicate: READ_GRAPH_STATE_PREDICATES.generation, object: '"9"^^<http://www.w3.org/2001/XMLSchema#integer>',
      }]);
    }
    await f.reader.refreshReadyState(f.readGraph);
    expect(f.reader.runtime.mirror.get(f.readGraph)).toMatchObject({ generation: 7, state: 'ready' });
  } finally { await f.close(); }
});

it('marks a read graph whose row was created while a registry refresh waited for its locks', async () => {
  const f = await fixture();
  try {
    const id = 'external-catalog';
    await f.reader.refreshReadyState(f.readGraph); // caches the registry, without sub-graphs
    // Another process registers a sub-graph.
    const meta = `did:dkg:context-graph:${id}/_meta`;
    const docs = `did:dkg:context-graph:${id}/docs`;
    await f.other.insert([
      { graph: meta, subject: docs, predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', object: 'http://dkg.io/ontology/SubGraph' },
      { graph: meta, subject: docs, predicate: 'http://schema.org/name', object: '"docs"' },
    ]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const holding = f.reader.runtime.locks.withLocks([f.readGraph], () => gate);
    const locks = vi.spyOn(f.reader.runtime.locks, 'withLocks');
    const refreshing = f.reader.refreshReadyState(f.readGraph);
    await vi.waitFor(() => expect(locks).toHaveBeenCalledWith([f.readGraph], expect.any(Function)), { timeout: 5_000 });
    // Meanwhile a build that took its membership from the cached registry creates its row.
    const swm = readGraphIri({ scope: readScope(id), layer: MemoryLayer.SharedWorkingMemory });
    const building = { readGraph: swm, state: 'building' as const, generation: 1, ...CURRENT_READ_GRAPH_VERSIONS };
    await f.raw.update(readGraphStateReset(building));
    f.reader.runtime.mirror.set(building);
    release();
    await holding;
    await refreshing;
    expect(f.reader.runtime.registries.get(id)?.subGraphNames).toEqual(['docs']);
    // Out of service, so the build cannot publish what the old membership gave it.
    expect(f.reader.runtime.mirror.get(swm)?.state).toBe('dirty');
  } finally { await f.close(); }
});
