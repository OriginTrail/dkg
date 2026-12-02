// SPDX-License-Identifier: Apache-2.0
import { expect, it, vi } from 'vitest';
import { MemoryLayer, readGraphIri, readScope } from '@origintrail-official/dkg-core';
import {
  createManagedOxigraphSparqlStoreV1, GraphSetIndexStore, ReadGraphStore, readGraphBackendRuntime,
  CURRENT_READ_GRAPH_VERSIONS, readGraphStateReset, workingMemoryIdentityRule,
} from '@origintrail-official/dkg-storage';
import { startOxigraphSparqlEndpoint } from '../../storage/test/helpers/oxigraph-sparql-endpoint.js';
import { DKGQueryEngine } from '../src/dkg-query-engine.js';

it.each(['after', 'during'] as const)('keeps ordinary and forced catalogs coherent %s a forced refresh', async when => {
  const endpoint = await startOxigraphSparqlEndpoint();
  let now = 100;
  const raw = createManagedOxigraphSparqlStoreV1({ ...endpoint, now: () => now });
  const other = createManagedOxigraphSparqlStoreV1(endpoint);
  const writer = new ReadGraphStore(other, readGraphBackendRuntime(undefined), 'sparql-http');
  const readerLayer = new ReadGraphStore(raw, readGraphBackendRuntime(undefined), 'sparql-http');
  const id = 'catalog-replacement';
  const graph = (n: number) => `did:dkg:context-graph:${id}/_verifiable_memory/0xaa/${n}`;
  const readGraph = readGraphIri({ scope: readScope(id), layer: MemoryLayer.VerifiableMemory });
  const row = { readGraph, state: 'ready' as const, generation: 7, ...CURRENT_READ_GRAPH_VERSIONS };
  const index = new GraphSetIndexStore(raw, { revalidateMs: 1000, now: () => now });
  const engine = new DKGQueryEngine(index, { readGraphs: {
    keeps: () => true, state: key => readerLayer.runtime.mirror.get(key),
    refreshReadyState: (key, options) => readerLayer.refreshReadyState(key, options),
    identity: workingMemoryIdentityRule({ defaultAgentAddress: '0x' + 'ab'.repeat(20), peerId: 'catalog-reader' }),
  } });
  const add = (n: number) => writer.insert([{ graph: graph(n), subject: `urn:s:${n}`, predicate: 'urn:p', object: '"value"' }]);
  const ask = (contextGraphId = id) => engine.query('SELECT ?s WHERE { ?s <urn:p> ?v GRAPH ?g { ?s <urn:p> ?v } } ORDER BY ?s', {
    contextGraphId, view: 'verifiable-memory', semantics: 'merged',
  });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let captured!: () => void;
  const waiting = new Promise<void>(resolve => { captured = resolve; });
  const drains: Promise<unknown>[] = [];
  let pending: ReturnType<typeof ask> | undefined;
  try {
    await other.update(readGraphStateReset(row));
    writer.runtime.mirror.set(row); readerLayer.runtime.mirror.set(row);
    await add(1);
    expect(await index.listGraphs()).toContain(graph(1)); // Seed the adapter's 30-second ordinary cache.
    await ask();
    await add(2);
    const expected = [{ s: 'urn:s:1' }, { s: 'urn:s:2' }];
    if (when === 'after') {
      expect((await ask()).bindings).toEqual(expected);
    } else {
      const list = raw.listGraphs.bind(raw);
      let held = false;
      vi.spyOn(raw, 'listGraphs').mockImplementation(async options => {
        const result = await list(options);
        if (!held && options?.graphInventoryRevision) { held = true; captured(); await gate; }
        return result;
      });
      pending = ask(); drains.push(Promise.allSettled([pending]));
      await waiting;
    }
    now += 1001;
    expect(await index.listGraphs()).toContain(graph(2)); // Ordinary readers share the refreshed adapter catalog.
    release();
    await Promise.all(drains);
    if (pending) expect((await pending).bindings).toEqual(expected);
    expect((await ask()).bindings).toEqual(expected);
    const anotherId = 'catalog-other-view';
    const anotherRow = { ...row, readGraph: readGraphIri({ scope: readScope(anotherId), layer: MemoryLayer.VerifiableMemory }) };
    await other.update(readGraphStateReset(anotherRow));
    writer.runtime.mirror.set(anotherRow); readerLayer.runtime.mirror.set(anotherRow);
    await writer.insert([{ graph: `did:dkg:context-graph:${anotherId}/_verifiable_memory/0xaa/1`, subject: 'urn:other', predicate: 'urn:p', object: '"value"' }]);
    expect((await ask(anotherId)).bindings).toEqual([{ s: 'urn:other' }]);
    expect((await ask()).bindings).toEqual(expected); // Certify the first view against the changed global catalog.
    const scans = vi.spyOn(raw, 'listGraphs'); scans.mockClear();
    expect((await ask()).bindings).toEqual(expected);
    expect((await ask(anotherId)).bindings).toEqual([{ s: 'urn:other' }]);
    expect(scans).not.toHaveBeenCalled();
  } finally {
    release(); await Promise.all(drains); vi.restoreAllMocks();
    await raw.close(); await other.close(); await endpoint.close();
  }
}, 60_000);
