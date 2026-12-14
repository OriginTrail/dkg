import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ReadGraphKey } from '@origintrail-official/dkg-core';
import { BlazegraphStore } from '../../src/adapters/blazegraph.js';
import { OxigraphStore } from '../../src/adapters/oxigraph.js';
import { BlazegraphNamespaceManager, blazegraphNamespaceApiUrlFromSparqlEndpoint } from '../../src/blazegraph-namespace-manager.js';
import { guardReadGraphPartition } from '../../src/read-graph-partition-store.js';
import { READ_GRAPH_BUILD_PROGRESS_PREDICATE, readStoredReadGraphBuildProgress } from '../../src/read-graph/build-progress.js';
import { wrapReadGraphLayer } from '../../src/read-graph/read-graph-store.js';
import { buildReadGraph, markReadGraphDirty, readStoredReadGraphRow, type ReadGraphJobContext } from '../../src/read-graph/rebuild.js';
import { servingReadGraphGeneration } from '../../src/read-graph/state.js';
import { StoreOperationTimeoutError } from '../../src/store-operation-timeout.js';
import type { TripleStoreConfig } from '../../src/triple-store-composition.js';
import type { TripleStore } from '../../src/triple-store.js';
import { IDENTITY, expectEqualToMembers, memberData } from './read-graph-builder-qualification.js';
import { AGENT, layerFixture, q } from './read-graph-layer-conformance.js';

/** The member graphs a copy batch names, or `undefined` for any other update. */
export function copiedGraphs(sparql: string): string[] | undefined {
  const values = /VALUES \?g \{([^}]*)\}/.exec(sparql)?.[1];
  return values === undefined ? undefined : [...values.matchAll(/<([^>]+)>/g)].map((match) => match[1]!);
}

/**
 * The copy batches an adapter is asked to send, each by the member graphs it names, failed ones included, and a hook
 * that sends each one: `send` is the adapter's own update.
 */
export function watchCopyBatches(adapter: TripleStore) {
  const watch: {
    readonly batches: string[][];
    send?: (graphs: readonly string[], send: () => Promise<void>) => Promise<void>;
    /** Every update that writes a record of progress, in order. */
    readonly records: string[];
  } = { batches: [], records: [] };
  const update = adapter.update!.bind(adapter);
  adapter.update = async (sparql, options) => {
    if (sparql.includes(READ_GRAPH_BUILD_PROGRESS_PREDICATE) && sparql.includes('INSERT')) watch.records.push(sparql);
    const graphs = copiedGraphs(sparql);
    if (graphs === undefined) return update(sparql, options);
    watch.batches.push(graphs);
    return watch.send ? watch.send(graphs, () => update(sparql, options)) : update(sparql, options);
  };
  return watch;
}

/**
 * A build that stops in the middle of its copies and goes on later, on one engine through its production adapter
 * under the read-graph layer: it copies none of the member graphs its record counts again, it takes the writes made
 * while it was stopped, and it ends equal to its members, as a direct comparison and the full check say. A copy batch
 * the store times out on goes again in place.
 */
export function readGraphBuildResumeSuite(backend: 'oxigraph' | 'blazegraph') {
  describe(`a read-graph build that goes on where it stopped (${backend})`, () => {
    let manager: BlazegraphNamespaceManager | undefined;
    let handles: Awaited<ReturnType<BlazegraphNamespaceManager['acquireMany']>> | undefined;
    let shared: { readonly url: string } | undefined;
    const run = `resume${randomUUID().slice(0, 8)}`;
    let sequence = 0;

    beforeAll(async () => {
      if (backend !== 'blazegraph') return;
      if (!process.env.BLAZEGRAPH_TEST_URL) throw new Error('The live Blazegraph lane requires BLAZEGRAPH_TEST_URL');
      manager = new BlazegraphNamespaceManager({ namespaceApiUrl: blazegraphNamespaceApiUrlFromSparqlEndpoint(process.env.BLAZEGRAPH_TEST_URL) });
      handles = await manager.acquireMany([`read-graph-build-resume-${randomUUID()}`]);
      shared = { url: handles[0]!.sparqlUrl };
    }, 60_000);
    afterAll(async () => {
      if (manager && handles) await manager.disposeAll(handles);
    }, 60_000);

    /**
     * A fresh context graph with ten more verifiable-memory graphs, over a fresh embedded store or the shared Blazegraph
     * namespace. Its whole verifiable-memory read graph copies one member graph per batch: the root and the `code`
     * sub-graph first, then `/1`, `/2`, `/r10` … `/r19` and the sub-graph's `/3`, and records its progress after each.
     */
    const open = async () => {
      const fixture = layerFixture(`${run}-${sequence += 1}`);
      const adapter: TripleStore = shared ? new BlazegraphStore(shared.url, { timeout: 120_000 }) : new OxigraphStore();
      const config: TripleStoreConfig = shared ? { backend: 'blazegraph', options: { url: shared.url } } : { backend: 'oxigraph' };
      const copies = watchCopyBatches(adapter);
      const layer = wrapReadGraphLayer(adapter, { ...config, readGraphs: { workingMemoryIdentity: IDENTITY } });
      const store = guardReadGraphPartition(layer);
      const context: ReadGraphJobContext = {
        store, batching: { graphsPerBatch: 1, maxGraphsPerBatch: 1, pauseRatio: 0, checkpointMs: 0, retryDelayMs: 1, batchAttempts: 3 },
      };
      const extra = Array.from({ length: 10 }, (_, i) => `${fixture.root}/_verifiable_memory/${AGENT}/r${10 + i}`);
      await adapter.insert([...fixture.facts, ...memberData(fixture), ...extra.flatMap((graph, i) => [q('urn:s:shared', '"both"', graph), q(`urn:s:r${i}`, `"r${i}"`, graph)])]);
      const listed = [`${fixture.root}/_verifiable_memory/${AGENT}/1`, `${fixture.root}/_verifiable_memory/${AGENT}/2`, ...extra, `${fixture.root}/code/_verifiable_memory/${AGENT}/3`];
      const order = [fixture.root, `${fixture.root}/code`, ...listed];
      const [vm] = fixture.keys as [ReadGraphKey];
      return { fixture, adapter, layer, store, context, copies, extra, order, vm, close: () => adapter.close() };
    };

    it('goes on past the member graphs it copied, takes the writes made while it was stopped, and ends equal to its members', async () => {
      const opened = await open();
      const { fixture, adapter, layer, store, context, copies, extra, order, vm } = opened;
      const { wholeVm } = fixture.readGraphs;
      try {
        // The sixth copy batch fails before it reaches the store.
        copies.send = (graphs, send) => (copies.batches.length === 6 ? Promise.reject(new Error('connection reset')) : send());
        await expect(buildReadGraph(context, vm)).rejects.toThrow('connection reset');
        expect(copies.batches.flat()).toEqual(order.slice(0, 6));
        const copied = order.slice(0, 5);
        const stopped = (await readStoredReadGraphRow(adapter, wholeVm)).row!;
        expect(stopped.state).toBe('building');
        expect(servingReadGraphGeneration(layer.runtime.mirror.get(wholeVm)), 'a read graph served while stopped').toBeUndefined();
        expect(await readStoredReadGraphBuildProgress(adapter, wholeVm)).toMatchObject({ generation: stopped.generation, constants: 2, after: extra[0] });

        // While it is stopped: writes to copied member graphs, a copied one dropped, a new one before the last copied
        // name, and one not copied yet. The layer maintains them all.
        const early = `${fixture.root}/_verifiable_memory/${AGENT}/0`;
        await store.insert([q('urn:s:added', '"added"', copied[2]!), q('urn:s:early', '"early"', early), q('urn:s:later', '"later"', extra[5]!)]);
        await store.delete([q('urn:s:2', '"v2"', copied[3]!)]);
        await store.dropGraph(extra[0]!);

        copies.send = undefined;
        copies.batches.length = 0;
        const resumed = await buildReadGraph(context, vm);
        expect(resumed).toMatchObject({ outcome: 'done', row: { state: 'ready', generation: stopped.generation + 2 } });
        // The two constants and the three listed graphs up to the last one recorded; the one dropped since is listed no more.
        expect(resumed.resumed).toBe(5);
        // None of the member graphs its record counts went again, and every one after them did, once.
        expect(copies.batches.flat()).toEqual(order.slice(5));
        await expectEqualToMembers(opened, vm, fixture.registry, 'once the build went on');
        expect(await readStoredReadGraphBuildProgress(adapter, wholeVm), 'the record of a ready read graph').toBeUndefined();
      } finally { await opened.close(); }
    }, 180_000);

    it('goes on from where it stopped after an abort', async () => {
      const opened = await open();
      const { fixture, adapter, context, copies, order, vm } = opened;
      try {
        const controller = new AbortController();
        copies.send = (graphs, send) => {
          if (copies.batches.length < 8) return send();
          controller.abort(new Error('closing'));
          return Promise.reject(controller.signal.reason);
        };
        await expect(buildReadGraph({ ...context, signal: controller.signal }, vm)).rejects.toThrow('closing');
        expect((await readStoredReadGraphRow(adapter, fixture.readGraphs.wholeVm)).row?.state).toBe('building');
        copies.send = undefined;
        copies.batches.length = 0;
        expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', resumed: 7 });
        expect(copies.batches.flat()).toEqual(order.slice(7));
        await expectEqualToMembers(opened, vm, fixture.registry, 'after the abort and the build that went on');
      } finally { await opened.close(); }
    }, 180_000);

    it('sends a copy batch the store timed out on again, in place, and the build does not stop', async () => {
      const opened = await open();
      const { fixture, context, copies, order, vm } = opened;
      try {
        // The store takes the fourth copy batch, and its answer comes too late.
        copies.send = async (graphs, send) => {
          await send();
          if (copies.batches.length === 4) throw new StoreOperationTimeoutError({ backend, operation: 'update', outcome: 'indeterminate' });
        };
        const result = await buildReadGraph(context, vm);
        expect(result).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
        expect(result.resumed).toBeUndefined();
        expect(copies.batches.flat()).toEqual([...order.slice(0, 4), order[3], ...order.slice(4)]);
        await expectEqualToMembers(opened, vm, fixture.registry, 'after a copy batch went again');
      } finally { await opened.close(); }
    }, 180_000);

    it('stops a build whose batch keeps timing out, and the next build goes on from that batch', async () => {
      const opened = await open();
      const { fixture, context, copies, extra, order, vm } = opened;
      try {
        copies.send = (graphs, send) => (graphs.includes(extra[3]!)
          ? Promise.reject(new StoreOperationTimeoutError({ backend, operation: 'update', outcome: 'not_started' }))
          : send());
        await expect(buildReadGraph(context, vm)).rejects.toMatchObject({ code: 'STORE_OPERATION_TIMEOUT' });
        // Three sends of that batch in all, as the batching allows.
        expect(copies.batches.filter((graphs) => graphs.includes(extra[3]!))).toHaveLength(3);
        copies.send = undefined;
        copies.batches.length = 0;
        expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', resumed: 7 });
        expect(copies.batches.flat()).toEqual(order.slice(7));
        await expectEqualToMembers(opened, vm, fixture.registry, 'after the build that went on');
      } finally { await opened.close(); }
    }, 180_000);

    it('starts over when the stopped build\'s row was marked dirty, and keeps one record while it copies', async () => {
      const opened = await open();
      const { fixture, adapter, context, copies, order, vm } = opened;
      const { wholeVm } = fixture.readGraphs;
      try {
        copies.send = (graphs, send) => (copies.batches.length === 5 ? Promise.reject(new Error('connection reset')) : send());
        await expect(buildReadGraph(context, vm)).rejects.toThrow('connection reset');
        // A record was written after every copy batch, and the store holds one.
        expect(copies.records.length).toBeGreaterThanOrEqual(4);
        const records = await adapter.query(`SELECT ?r WHERE { GRAPH ?g { <${wholeVm}> <${READ_GRAPH_BUILD_PROGRESS_PREDICATE}> ?r } }`);
        expect(records.type === 'bindings' ? records.bindings : []).toHaveLength(1);
        // A check, or a write the layer could not maintain, marks the row dirty: its copies are no longer known good.
        await markReadGraphDirty(context, wholeVm);
        copies.send = undefined;
        copies.batches.length = 0;
        const rebuilt = await buildReadGraph(context, vm);
        expect(rebuilt).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
        expect(rebuilt.resumed).toBeUndefined();
        expect(copies.batches.flat()).toEqual(order);
        await expectEqualToMembers(opened, vm, fixture.registry, 'after the build started over');
      } finally { await opened.close(); }
    }, 180_000);
  });
}
