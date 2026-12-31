import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ReadGraphKey } from '@origintrail-official/dkg-core';
import { BlazegraphStore } from '../../src/adapters/blazegraph.js';
import { OxigraphStore } from '../../src/adapters/oxigraph.js';
import { BlazegraphNamespaceManager, blazegraphNamespaceApiUrlFromSparqlEndpoint } from '../../src/blazegraph-namespace-manager.js';
import { guardReadGraphPartition } from '../../src/read-graph-partition-store.js';
import { readGraphCapabilitiesOf, streamingAdapterOf, type ReadGraphStreamingAdapter } from '../../src/read-graph/adapter-contract.js';
import { READ_GRAPH_BUILD_PROGRESS_PREDICATE, readStoredReadGraphBuildProgress } from '../../src/read-graph/build-progress.js';
import { ReadGraphBuilder } from '../../src/read-graph/builder.js';
import { readGraphMembership } from '../../src/read-graph/membership.js';
import { wrapReadGraphLayer } from '../../src/read-graph/read-graph-store.js';
import { buildReadGraph, markReadGraphDirty, readStoredReadGraphRow, repairReadGraph, type ReadGraphJobContext } from '../../src/read-graph/rebuild.js';
import { servingReadGraphGeneration } from '../../src/read-graph/state.js';
import { readGraphHeldTripleCount, readGraphMemberPageQuery, readGraphMemberStreamQuery } from '../../src/read-graph/statements.js';
import { StoreOperationTimeoutError } from '../../src/store-operation-timeout.js';
import { StorePriorityScheduler, StoreSchedulerBusyError } from '../../src/store-priority-scheduler.js';
import type { TripleStoreConfig } from '../../src/triple-store-composition.js';
import type { SelectResult, TripleStore } from '../../src/triple-store.js';
import { runsOnBlazegraph, untilRunsOnBlazegraph } from './blazegraph-running-queries.js';
import { IDENTITY, expectEqualToMembers, memberData, streamAsBlazegraphDoes } from './read-graph-builder-qualification.js';
import { AGENT, layerFixture, q } from './read-graph-layer-conformance.js';

/** The member graphs a copy batch names, or `undefined` for any other update. */
export function copiedGraphs(sparql: string): string[] | undefined {
  const values = /VALUES \?g \{([^{}]*)\}/.exec(sparql)?.[1];
  return values === undefined ? undefined : [...values.matchAll(/<([^<>]+)>/g)].map((match) => match[1]!);
}

/** A copy by keys, a window of a member graph past the copy budget: the graph, and whether it names blank-node triples. */
function keyedCopyOf(sparql: string): { readonly graph: string; readonly spread: boolean } | undefined {
  if (!sparql.startsWith('INSERT { GRAPH <') || copiedGraphs(sparql) !== undefined) return undefined;
  const where = sparql.slice(sparql.indexOf('WHERE {'));
  const graph = /GRAPH <([^>]+)> \{ \?s \?p \?o \}/.exec(where)?.[1];
  return graph === undefined ? undefined : { graph, spread: where.includes('isBlank(') };
}

/**
 * The copy batches an adapter is asked to send, each by the member graphs it names, failed ones included, and a hook
 * that sends each one: `send` is the adapter's own update. Copies by keys, the windows of a member graph past the copy
 * budget, likewise.
 */
export function watchCopyBatches(adapter: TripleStore) {
  const watch: {
    readonly batches: string[][];
    send?: (graphs: readonly string[], send: () => Promise<void>) => Promise<void>;
    readonly windows: Array<{ readonly graph: string; readonly sparql: string }>;
    sendWindow?: (spread: boolean, send: () => Promise<void>) => Promise<void>;
    /** Every update that writes a record of progress, in order. */
    readonly records: string[];
  } = { batches: [], windows: [], records: [] };
  const update = adapter.update!.bind(adapter);
  adapter.update = async (sparql, options) => {
    if (sparql.includes(READ_GRAPH_BUILD_PROGRESS_PREDICATE) && sparql.includes('INSERT')) watch.records.push(sparql);
    const window = keyedCopyOf(sparql);
    if (window !== undefined) {
      watch.windows.push({ graph: window.graph, sparql });
      return watch.sendWindow ? watch.sendWindow(window.spread, () => update(sparql, options)) : update(sparql, options);
    }
    const graphs = copiedGraphs(sparql);
    if (graphs === undefined) return update(sparql, options);
    watch.batches.push(graphs);
    return watch.send ? watch.send(graphs, () => update(sparql, options)) : update(sparql, options);
  };
  return watch;
}

/**
 * How many times a copy of `graph` in windows of `budget` triples began again: a second streamed read of it, or a read
 * of its first page after one of a later page. A window that goes again reads its own page again, not the first.
 */
function watchRestarts(adapter: TripleStore, graph: string, budget: number): { restarts: number } {
  const seen = { restarts: 0 };
  const pages = new Map(Array.from({ length: 64 }, (_, i) => [readGraphMemberPageQuery(graph, { offset: i * budget, limit: budget }), i * budget]));
  let furthest = 0;
  const query = adapter.query.bind(adapter);
  adapter.query = (sparql, options) => {
    const offset = pages.get(sparql);
    if (offset === 0 && furthest > 0) seen.restarts += 1;
    if (offset !== undefined) furthest = offset === 0 ? 0 : Math.max(furthest, offset);
    return query(sparql, options);
  };
  const streaming = streamingAdapterOf(adapter);
  if (streaming !== undefined) {
    let reads = 0;
    const streamSelect = streaming.streamSelect.bind(adapter);
    (adapter as TripleStore & ReadGraphStreamingAdapter).streamSelect = (sparql, options) => {
      if (sparql === readGraphMemberStreamQuery(graph) && (reads += 1) > 1) seen.restarts += 1;
      return streamSelect(sparql, options);
    };
  }
  return seen;
}

/**
 * A build that stops in the middle of its copies and goes on later, on one engine through its production adapter
 * under the read-graph layer: it copies none of the member graphs its record counts again, it takes the writes made
 * while it was stopped, and it ends equal to its members, as a direct comparison and the full check say. A copy batch
 * the store times out on goes again in place; so does a window of a member graph past the copy budget, from pages on
 * Oxigraph and from one streamed read on Blazegraph, and the record moves past that graph only once all of it is
 * copied.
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
     * With `large`, `/r12` holds that many triples more, two of them with a blank node, for a copy in windows; so does the
     * root in its place, with `at`. `reads` says how the copy reads a member graph to take windows from, as in the
     * builder's qualification: as the adapter declares, in one streamed read as Blazegraph does, or not at all. `slots`
     * are the store's on Blazegraph: four, as a node with four CPUs or more has by default, on a runner with fewer too.
     */
    const open = async (large = 0, reads: 'own' | 'streamed' | 'generic' = 'own', { slots = 4, at = 'r12' as 'r12' | 'root' } = {}) => {
      const fixture = layerFixture(`${run}-${sequence += 1}`);
      const adapter: TripleStore = shared
        ? new BlazegraphStore(shared.url, { timeout: 120_000, scheduler: new StorePriorityScheduler({ maxConcurrent: slots }) }) : new OxigraphStore();
      if (reads === 'generic') {
        const { memberPages: _, ...capabilities } = readGraphCapabilitiesOf(adapter)!;
        Object.defineProperty(adapter, 'readGraphCapabilities', { value: capabilities });
      }
      if (reads === 'streamed' && streamingAdapterOf(adapter) === undefined) streamAsBlazegraphDoes(adapter);
      const config: TripleStoreConfig = shared ? { backend: 'blazegraph', options: { url: shared.url } } : { backend: 'oxigraph' };
      const copies = watchCopyBatches(adapter);
      const layer = wrapReadGraphLayer(adapter, { ...config, readGraphs: { workingMemoryIdentity: IDENTITY } });
      const store = guardReadGraphPartition(layer);
      const context: ReadGraphJobContext = {
        store, batching: { graphsPerBatch: 1, maxGraphsPerBatch: 1, pauseRatio: 0, checkpointMs: 0, retryDelayMs: 1, batchAttempts: 3 },
      };
      const extra = Array.from({ length: 10 }, (_, i) => `${fixture.root}/_verifiable_memory/${AGENT}/r${10 + i}`);
      const big = at === 'root' ? fixture.root : extra[2]!;
      const bulk = large === 0 ? [] : [
        ...Array.from({ length: large - 2 }, (_, i) => q(`urn:s:big${i}`, `"b${i}"`, big)),
        { subject: '_:held', predicate: 'urn:p:blank', object: '"blank"', graph: big },
        { subject: 'urn:s:holder', predicate: 'urn:p:blank', object: '_:held', graph: big },
      ];
      await adapter.insert([...fixture.facts, ...memberData(fixture), ...extra.flatMap((graph, i) => [q('urn:s:shared', '"both"', graph), q(`urn:s:r${i}`, `"r${i}"`, graph)]), ...bulk]);
      const listed = [`${fixture.root}/_verifiable_memory/${AGENT}/1`, `${fixture.root}/_verifiable_memory/${AGENT}/2`, ...extra, `${fixture.root}/code/_verifiable_memory/${AGENT}/3`];
      const order = [fixture.root, `${fixture.root}/code`, ...listed];
      const [vm] = fixture.keys as [ReadGraphKey];
      return { fixture, adapter, layer, store, context, copies, extra, big, order, vm, close: () => adapter.close() };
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

    it('moves its record past a member graph it copies in windows only once every window of it has returned', async () => {
      const opened = await open(22);
      const { fixture, adapter, context, copies, extra, order, vm } = opened;
      const windowed = { ...context, batching: { ...context.batching, triplesPerCopy: 6 } };
      try {
        // The third window of `/r12`, which holds more than one copy may move, fails before it reaches the store.
        copies.sendWindow = (spread, send) => (copies.windows.length === 3 ? Promise.reject(new Error('connection reset')) : send());
        await expect(buildReadGraph(windowed, vm)).rejects.toThrow('connection reset');
        expect(copies.batches.flat()).toEqual(order.slice(0, 6));
        expect(copies.windows.map((window) => window.graph)).toEqual([extra[2], extra[2], extra[2]]);
        // Two of its windows were copied, and the record still stops at the graph before it.
        expect(await readStoredReadGraphBuildProgress(adapter, fixture.readGraphs.wholeVm)).toMatchObject({ constants: 2, after: extra[1] });
        copies.sendWindow = undefined;
        copies.batches.length = 0;
        copies.windows.length = 0;
        expect(await buildReadGraph(windowed, vm)).toMatchObject({ outcome: 'done', resumed: 6 });
        // `/r12` is copied again, from its first window, and every graph after it once.
        expect(copies.windows.length).toBeGreaterThan(3);
        expect(copies.batches.flat()).toEqual(order.slice(7));
        await expectEqualToMembers(opened, vm, fixture.registry, 'after the build went on from before the graph it copied in windows');
      } finally { await opened.close(); }
    }, 180_000);

    // Windows read as the adapter declares, and on the embedded store also from one streamed read, as Blazegraph reads them.
    for (const reads of backend === 'oxigraph' ? ['own', 'streamed'] as const : ['own'] as const) {
      it(`sends a window the store timed out on again, in place, and the copy of its graph goes on (${reads} reads)`, async () => {
        const opened = await open(22, reads);
        const { fixture, adapter, context, copies, extra, vm } = opened;
        const read = watchRestarts(adapter, extra[2]!, 6);
        try {
          // The store takes the third window, and its answer comes too late.
          copies.sendWindow = async (spread, send) => {
            await send();
            if (copies.windows.length === 3) throw new StoreOperationTimeoutError({ backend, operation: 'update', outcome: 'indeterminate' });
          };
          const result = await buildReadGraph({ ...context, batching: { ...context.batching, triplesPerCopy: 6 } }, vm);
          expect(result).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
          expect(result.resumed).toBeUndefined();
          // The window went again, and the copy of the graph did not begin again: it went on from that window.
          expect(copies.windows.slice(3).map((window) => window.sparql)).toContain(copies.windows[2]!.sparql);
          expect(read.restarts).toBe(0);
          await expectEqualToMembers(opened, vm, fixture.registry, 'after a window went again');
        } finally { await opened.close(); }
      }, 180_000);

      it(`copies a window again with the blank-node triples it planned, when the store timed out on their copy (${reads} reads)`, async () => {
        const opened = await open(22, reads);
        const { fixture, adapter, context, copies, extra, vm } = opened;
        const read = watchRestarts(adapter, extra[2]!, 6);
        try {
          // The copy of the triples a blank node keeps together times out once, before it reaches the store.
          let timedOut = false;
          copies.sendWindow = (spread, send) => {
            if (!spread || timedOut) return send();
            timedOut = true;
            return Promise.reject(new StoreOperationTimeoutError({ backend, operation: 'update', outcome: 'not_started' }));
          };
          const result = await buildReadGraph({ ...context, batching: { ...context.batching, triplesPerCopy: 6 } }, vm);
          expect(result).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
          expect(timedOut).toBe(true);
          expect(read.restarts).toBe(0);
          await expectEqualToMembers(opened, vm, fixture.registry, 'after a window with blank-node triples went again');
        } finally { await opened.close(); }
      }, 180_000);
    }

    /** The numbers in one row of an answer. */
    const numbers = (answer: SelectResult, names: string[]) => names.map((name) => Number(/\d+/.exec(answer.bindings[0]![name]!)![0]));

    /**
     * The same count, whose two numbers Blazegraph works out only after a part that takes it seconds, since each includes
     * the result of that part: a join of `graph` with itself five times, which takes the `VALUES` to be slow. The status
     * page lists the query while it runs, but not while a part of it runs that began in the same millisecond: a short part
     * comes before the slow one.
     */
    const slowed = (count: string, graph: string, slow: string): string => {
      const part = (name: string, times: number, before: string) => ` WITH { SELECT (COUNT(*) AS ?${name}) WHERE { ${before} `
        + `${Array.from({ length: times }, (_, i) => `GRAPH <${graph}> { ?s${i} ?p${i} ?o${i} }`).join(' ')} } } AS %${name}`;
      return count.replace(' WHERE {', `${part('short', 3, '')}${part(slow, 5, 'INCLUDE %short . VALUES ?round { 1 }')} WHERE {`)
        .replace(/ AS \?(?:size|n)\) WHERE \{/g, `$& INCLUDE %${slow} .`);
    };

    /**
     * `/r12`, or the root, past the copy budget, copied from one streamed read, the end of whose copy the store times out
     * on `timeouts` times: how many counts went out, and what happens before the next one does, or while it is on its
     * way. Its answer waits for that; with `atWork`, Blazegraph has yet to work out the numbers when that has ended.
     */
    const countTimingOut = async (timeouts: number, { checkpointMs = 0, atWork = false, ...fixed }: { checkpointMs?: number; atWork?: boolean; slots?: number; at?: 'r12' | 'root' } = {}) => {
      // On the embedded store from one streamed read, as Blazegraph reads; on Blazegraph as its adapter reads.
      const opened = await open(22, backend === 'oxigraph' ? 'streamed' : 'own', fixed);
      const { fixture, adapter, context, big } = opened;
      const read = watchRestarts(adapter, big, 6);
      const count = readGraphHeldTripleCount(fixture.readGraphs.wholeVm, big);
      const streaming = adapter as TripleStore & ReadGraphStreamingAdapter;
      const longSelect = streaming.longSelect!.bind(adapter);
      type Hook = () => Promise<unknown>;
      const counts: { sent: number; timeouts: number; before?: Hook; during?: Hook; found?: number[] } = { sent: 0, timeouts };
      const run = async (when: 'before' | 'during') => {
        const hook = counts[when];
        counts[when] = undefined;
        // What takes the read graph's lock, or a slot of the store, ends here only while the count holds neither.
        if (hook) await Promise.race([hook(), sleep(20_000, undefined, { ref: false }).then(() => { throw new Error('The count held up other work'); })]);
      };
      streaming.longSelect = async (sparql, options) => {
        if (sparql !== count) return longSelect(sparql, options);
        counts.sent += 1;
        await run('before');
        if (counts.timeouts > 0) {
          counts.timeouts -= 1;
          await run('during');
          throw new StoreOperationTimeoutError({ backend, operation: 'query', outcome: 'indeterminate' });
        }
        if (!atWork || shared === undefined) {
          const answer = longSelect(sparql, options);
          await run('during');
          return answer;
        }
        const marker = `slow${randomUUID().replaceAll('-', '')}`;
        const answer = longSelect(slowed(sparql, big, marker), options);
        answer.catch(() => undefined);
        await untilRunsOnBlazegraph(shared.url, marker);
        await run('during');
        expect(await runsOnBlazegraph(shared.url, marker), 'the count still runs on the server').toBe(true);
        counts.found = numbers(await answer, ['size', 'n']);
        return answer;
      };
      const windowed = { ...context, batching: { ...context.batching, triplesPerCopy: 6, checkpointMs } };
      return { opened, read, counts, windowed, build: () => buildReadGraph(windowed, opened.vm) };
    };

    /** A test of what Blazegraph has no part in: on the embedded store alone, since the live lane's job has a time limit. */
    const onEmbedded = (name: string, run: () => Promise<void>) => { if (backend === 'oxigraph') it(name, run, 180_000); };

    it('counts the end of a copy from one streamed read once, and leaves each later build only the count while it fails', async () => {
      const { opened, read, counts, build } = await countTimingOut(2);
      const { fixture, adapter, store, copies, extra, vm } = opened;
      const { wholeVm } = fixture.readGraphs;
      try {
        // The count due is on record while the first count is still on its way, after the graphs copied before it.
        const due = { constants: 2, after: extra[1], counting: [extra[2]] };
        counts.during = async () => expect(await readStoredReadGraphBuildProgress(adapter, wholeVm)).toMatchObject(due);
        await expect(build()).rejects.toMatchObject({ code: 'STORE_OPERATION_TIMEOUT' });
        expect(counts.during, 'the first count').toBeUndefined();
        expect(counts.sent).toBe(1);
        expect(await readStoredReadGraphBuildProgress(adapter, wholeVm)).toMatchObject(due);

        // A graph that joins meanwhile, before the one to count, is copied first, and its record still names the count.
        const between = `${extra[1]}a`;
        await store.insert([q('urn:s:between', '"between"', between)]);
        counts.during = async () => expect(await readStoredReadGraphBuildProgress(adapter, wholeVm)).toMatchObject({ ...due, after: between });
        copies.records.length = 0;
        await expect(build()).rejects.toMatchObject({ code: 'STORE_OPERATION_TIMEOUT' });
        expect(counts.during, 'the second count').toBeUndefined();
        expect(copies.records.filter((record) => !record.includes('v2-count'))).toEqual([]);

        copies.records.length = 0;
        expect(await build()).toMatchObject({ outcome: 'done', resumed: 7, row: { state: 'ready' } });
        // One count a build, after one read of the graph in all.
        expect([counts.sent, read.restarts]).toEqual([3, 0]);
        // Once counted, the graph is copied, and no count is due.
        expect(copies.records.at(-1)).not.toContain('v2-count');
        await expectEqualToMembers(opened, vm, fixture.registry, 'after the count went through');
      } finally { await opened.close(); }
    }, 180_000);

    it.each(backend === 'oxigraph' ? [0, 600_000] : [0])('leaves two counts due when that of a large graph that joins before the first fails too, and copies neither graph again (a record every %i ms)', async (checkpointMs) => {
      const { opened, read, counts, build } = await countTimingOut(2, { checkpointMs });
      const { fixture, adapter, store, copies, extra, vm } = opened;
      const { wholeVm } = fixture.readGraphs;
      const between = `${extra[1]}a`;
      const streaming = adapter as TripleStore & ReadGraphStreamingAdapter;
      const longSelect = streaming.longSelect!;
      /** The counts of the graph that joins; the store times out on the first. */
      let joinedCounts = 0;
      streaming.longSelect = (sparql, options) => {
        if (sparql !== readGraphHeldTripleCount(wholeVm, between)) return longSelect(sparql, options);
        joinedCounts += 1;
        return joinedCounts === 1 ? Promise.reject(new StoreOperationTimeoutError({ backend, operation: 'query', outcome: 'indeterminate' })) : longSelect(sparql, options);
      };
      /** The next build fails on a count, and leaves `due`, with a count on record throughout. */
      const fails = async (due: { after: string; counting: string[] }) => {
        copies.records.length = 0;
        await expect(build()).rejects.toMatchObject({ code: 'STORE_OPERATION_TIMEOUT' });
        expect(await readStoredReadGraphBuildProgress(adapter, wholeVm)).toMatchObject({ constants: 2, ...due });
        return copies.records.filter((record) => !record.includes('v2-count'));
      };
      try {
        await fails({ after: extra[1]!, counting: [extra[2]!] });

        // Past the copy budget, so its copy ends with a count of its own.
        await store.insert(Array.from({ length: 7 }, (_, i) => q(`urn:s:between${i}`, `"${i}"`, between)));
        copies.windows.length = 0;
        expect(await fails({ after: extra[1]!, counting: [extra[2]!, between] })).toEqual([]);
        expect(copies.windows.length).toBeGreaterThan(1);
        expect(copies.windows.every((window) => window.sparql.includes(`<${between}>`))).toBe(true);

        copies.windows.length = 0;
        expect(await fails({ after: between, counting: [extra[2]!] })).toEqual([]);
        expect(await build()).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
        // After its one copy, each graph is only counted: once a build, until its count goes through.
        expect([counts.sent, joinedCounts, read.restarts, copies.windows]).toEqual([3, 2, 0, []]);
        await expectEqualToMembers(opened, vm, fixture.registry, 'after both counts went through');
      } finally { await opened.close(); }
    }, 180_000);

    onEmbedded('leaves a later build only the count of a constant graph too, before any listed graph is copied', async () => {
      const { opened, read, counts, build } = await countTimingOut(1, { at: 'root' });
      const { fixture, adapter, copies, order, vm } = opened;
      try {
        await expect(build()).rejects.toMatchObject({ code: 'STORE_OPERATION_TIMEOUT' });
        const due = (await readStoredReadGraphBuildProgress(adapter, fixture.readGraphs.wholeVm))!;
        expect(due).toMatchObject({ constants: 0, counting: [fixture.root] });
        expect(due.after).toBeUndefined();
        copies.batches.length = 0;
        copies.windows.length = 0;
        expect(await build()).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
        expect([counts.sent, read.restarts]).toEqual([2, 0]);
        // Every graph after the root, once, and no window of the root.
        expect(copies.windows).toEqual([]);
        expect(copies.batches.flat()).toEqual(order.slice(1));
        await expectEqualToMembers(opened, vm, fixture.registry, 'after the count of the root went through');
      } finally { await opened.close(); }
    });

    onEmbedded('records that a count is due at once, however short the time since the last record, and again when the store is too busy for that', async () => {
      const { opened, read, counts, build } = await countTimingOut(1, { checkpointMs: 600_000 });
      const { fixture, adapter, extra, vm } = opened;
      const { wholeVm } = fixture.readGraphs;
      try {
        const update = adapter.update!.bind(adapter);
        let refused = 0;
        adapter.update = (sparql, options) => {
          if (refused === 2 || !sparql.includes('v2-count')) return update(sparql, options);
          refused += 1;
          return Promise.reject(new StoreSchedulerBusyError('queue_wait_timeout', 'background', 'storage.readGraphBuild', { storeOperation: 'update' }));
        };
        counts.during = async () => expect(await readStoredReadGraphBuildProgress(adapter, wholeVm)).toMatchObject({ after: extra[1], counting: [extra[2]] });
        await expect(build()).rejects.toMatchObject({ code: 'STORE_OPERATION_TIMEOUT' });
        expect([refused, counts.during]).toEqual([2, undefined]);
        expect(await build()).toMatchObject({ outcome: 'done', resumed: 6, row: { state: 'ready' } });
        expect(read.restarts).toBe(0);
        await expectEqualToMembers(opened, vm, fixture.registry, 'after the count the record named');
      } finally { await opened.close(); }
    });

    onEmbedded('goes on to the count when the store never takes the record that it is due', async () => {
      const { opened, read, counts, build } = await countTimingOut(0);
      const { fixture, adapter, vm } = opened;
      try {
        const update = adapter.update!.bind(adapter);
        let refused = 0;
        adapter.update = (sparql, options) => {
          if (!sparql.includes('v2-count')) return update(sparql, options);
          refused += 1;
          return Promise.reject(new StoreSchedulerBusyError('queue_wait_timeout', 'background', 'storage.readGraphBuild', { storeOperation: 'update' }));
        };
        expect(await build()).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
        // As often as a batch goes, and no more.
        expect(refused).toBe(3);
        expect([counts.sent, read.restarts]).toEqual([1, 0]);
        await expectEqualToMembers(opened, vm, fixture.registry, 'after a count no record named');
      } finally { await opened.close(); }
    });

    onEmbedded('copies the graph again when neither its count nor the record that the count is due went through', async () => {
      const { opened, read, counts, build } = await countTimingOut(1);
      const { fixture, adapter, copies, extra, vm } = opened;
      const { wholeVm } = fixture.readGraphs;
      const update = adapter.update!.bind(adapter);
      try {
        adapter.update = (sparql, options) => (sparql.includes('v2-count')
          ? Promise.reject(new StoreSchedulerBusyError('queue_wait_timeout', 'background', 'storage.readGraphBuild', { storeOperation: 'update' })) : update(sparql, options));
        await expect(build()).rejects.toMatchObject({ code: 'STORE_OPERATION_TIMEOUT' });
        // The last record the store took ends before the graph.
        const left = (await readStoredReadGraphBuildProgress(adapter, wholeVm))!;
        expect([left.constants, left.after, left.counting]).toEqual([2, extra[1], undefined]);

        adapter.update = update;
        copies.windows.length = 0;
        expect(await build()).toMatchObject({ outcome: 'done', resumed: 6, row: { state: 'ready' } });
        expect([counts.sent, read.restarts]).toEqual([2, 1]);
        expect(copies.windows.length).toBeGreaterThan(1);
        await expectEqualToMembers(opened, vm, fixture.registry, 'after the graph was copied again');
      } finally { await opened.close(); }
    });

    onEmbedded('reads the graph again when the count a later build took up falls short, and again when the store times out on that read', async () => {
      const { opened, read, counts, build } = await countTimingOut(1);
      const { fixture, adapter, copies, extra, vm } = opened;
      try {
        await expect(build()).rejects.toMatchObject({ code: 'STORE_OPERATION_TIMEOUT' });
        copies.windows.length = 0;
        // Below the layer, the read graph loses a triple of the graph whose count is due, as a read cut short leaves out.
        await adapter.delete([q('urn:s:big0', '"b0"', fixture.readGraphs.wholeVm)]);
        const streaming = adapter as TripleStore & ReadGraphStreamingAdapter;
        const streamSelect = streaming.streamSelect.bind(adapter);
        let timedOut = false;
        streaming.streamSelect = (sparql, options) => {
          if (timedOut || sparql !== readGraphMemberStreamQuery(extra[2]!)) return streamSelect(sparql, options);
          timedOut = true;
          return Promise.reject(new StoreOperationTimeoutError({ backend, operation: 'query', outcome: 'indeterminate' }));
        };
        expect(await build()).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
        // The count fell short, the graph was read again, and its end counted again: a read that never opened is no start.
        expect(timedOut).toBe(true);
        expect([counts.sent, read.restarts]).toEqual([3, 1]);
        // Only the part of the graph that lacks the triple was copied again.
        expect(copies.windows).toHaveLength(1);
        expect(await readStoredReadGraphBuildProgress(adapter, fixture.readGraphs.wholeVm)).toBeUndefined();
        await expectEqualToMembers(opened, vm, fixture.registry, 'after the graph was read again');
      } finally { await opened.close(); }
    });

    onEmbedded('reads the graph again after a count that fell short, also when the store timed out as the first read opened', async () => {
      const { opened, read, counts, build } = await countTimingOut(0);
      const { fixture, adapter, extra, vm } = opened;
      const streaming = adapter as TripleStore & ReadGraphStreamingAdapter;
      const streamSelect = streaming.streamSelect.bind(adapter);
      let timedOut = false;
      streaming.streamSelect = (sparql, options) => {
        if (timedOut || sparql !== readGraphMemberStreamQuery(extra[2]!)) return streamSelect(sparql, options);
        timedOut = true;
        return Promise.reject(new StoreOperationTimeoutError({ backend, operation: 'query', outcome: 'indeterminate' }));
      };
      try {
        // Below the layer, the read graph loses a triple that the copy moved, before its first count only.
        counts.before = () => adapter.delete([q('urn:s:big0', '"b0"', fixture.readGraphs.wholeVm)]);
        // A copy has two starts, and a read that never opened is none of them.
        expect(await build()).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
        expect([timedOut, counts.sent, read.restarts]).toEqual([true, 2, 1]);
        await expectEqualToMembers(opened, vm, fixture.registry, 'after the second start');
      } finally { await opened.close(); }
    });

    // With four slots, background work has one of Blazegraph's; with two, all work but acknowledgements shares one.
    for (const slots of backend === 'blazegraph' ? [4, 2] : [4]) {
      it(`counts without the lock or a slot of the store: writes land while the count is on its way, and the build ends with them (${slots} slots)`, async () => {
        const { opened, read, counts, build } = await countTimingOut(0, { slots, atWork: true });
        const { fixture, store, extra, vm } = opened;
        const meta = `${fixture.root}/_meta`;
        try {
          let held = 0;
          counts.during = async () => {
            [held] = numbers(await store.query(`SELECT (COUNT(*) AS ?n) WHERE { GRAPH <${extra[2]!}> { ?s ?p ?o } }`) as SelectResult, ['n']) as [number];
            // To the graph it counts, to one it copied, and to one it has yet to copy.
            await store.insert([2, 0, 5].map((graph) => q('urn:s:meanwhile', `"in ${graph}"`, extra[graph]!)));
            // The graph it counts ends with two triples fewer.
            await store.delete([1, 3, 4].map((i) => q(`urn:s:big${i}`, `"b${i}"`, extra[2]!)));
            // In the background, as a sync round writes, to the graph the registry's facts are in: the layer reads the
            // registry again after it, and marks the read graph dirty where it cannot.
            await store.update!(`INSERT DATA { GRAPH <${meta}> { <urn:s:stamp> <urn:p:stage> "final" } }`, { priority: 'background', writtenGraphs: [meta] });
            // All of them are in those graphs by now.
            const written = ['urn:s:meanwhile', 'urn:s:stamp', ...[1, 3, 4].map((i) => `urn:s:big${i}`)];
            const landed = await store.query(`SELECT ?g ?s WHERE { VALUES ?g { ${[...extra, meta].map((graph) => `<${graph}>`).join(' ')} } VALUES ?s { ${written.map((subject) => `<${subject}>`).join(' ')} } GRAPH ?g { ?s ?p ?o } }`) as SelectResult;
            expect(landed.bindings.map((row) => `${row.g} ${row.s}`).sort()).toEqual([...[0, 2, 5].map((graph) => `${extra[graph]} urn:s:meanwhile`), `${meta} urn:s:stamp`].sort());
          };
          expect(await build()).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
          expect(counts.during).toBeUndefined();
          expect([counts.sent, read.restarts]).toEqual([1, 0]);
          // Worked out after those writes landed, both numbers are still from the one state the count began on.
          if (backend === 'blazegraph') expect(counts.found).toEqual([held, held]);
          await expectEqualToMembers(opened, vm, fixture.registry, 'after writes during the count');
        } finally { await opened.close(); }
      }, 180_000);
    }

    it('closes the builder while the count is on its way, without waiting for it, and leaves a later build only the count', async () => {
      const { opened, read, counts, windowed, build } = await countTimingOut(0);
      const { fixture, adapter, extra, big, vm } = opened;
      const { wholeVm } = fixture.readGraphs;
      const streaming = adapter as TripleStore & ReadGraphStreamingAdapter;
      const longSelect = streaming.longSelect!;
      const marker = `slow${randomUUID().replaceAll('-', '')}`;
      let started: () => void;
      let giveUp: ((error: Error) => void) | undefined;
      const sent = new Promise<void>((resolve) => { started = resolve; });
      // Blazegraph works on it for seconds, and the embedded store never answers it: only the builder's signal ends the wait.
      streaming.longSelect = (sparql, options) => {
        started();
        if (shared !== undefined) return longSelect(slowed(sparql, big, marker), options);
        return new Promise((_, reject) => {
          giveUp = reject;
          options?.signal?.addEventListener('abort', () => reject(options.signal!.reason as Error), { once: true });
        });
      };
      const builder = new ReadGraphBuilder({ ...windowed, wanted: () => [vm] });
      try {
        builder.start();
        await sent;
        if (shared !== undefined) await untilRunsOnBlazegraph(shared.url, marker);
        const closed = builder.close().then(() => 'closed');
        expect(await Promise.race([closed, sleep(2_000, 'still counting', { ref: false })])).toBe('closed');
        expect((await readStoredReadGraphRow(adapter, wholeVm)).row?.state).toBe('building');
        expect(await readStoredReadGraphBuildProgress(adapter, wholeVm)).toMatchObject({ constants: 2, after: extra[1], counting: [extra[2]] });

        streaming.longSelect = longSelect;
        expect(await build()).toMatchObject({ outcome: 'done', resumed: 6, row: { state: 'ready' } });
        expect([counts.sent, read.restarts]).toEqual([1, 0]);
        await expectEqualToMembers(opened, vm, fixture.registry, 'after the builder closed during the count');
      } finally {
        giveUp?.(new Error('The test is over'));
        await builder.close();
        await opened.close();
      }
    }, 180_000);

    onEmbedded('lets foreground work that waits on the store go before the count', async () => {
      const { opened, counts, build } = await countTimingOut(0);
      const { fixture, adapter, store, vm } = opened;
      const went: string[] = [];
      let queued = 0;
      try {
        Object.assign(store, { getPressureSnapshot: () => ({ normalQueued: queued, ackQueued: 0 }) });
        const update = adapter.update!.bind(adapter);
        adapter.update = async (sparql, options) => {
          await update(sparql, options);
          if (!sparql.includes('v2-count')) return;
          // It queues as the record that the count is due lands.
          queued = 1;
          void sleep(300).then(() => { went.push('foreground'); queued = 0; });
        };
        counts.before = async () => { went.push('count'); };
        expect(await build()).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
        expect(went).toEqual(['foreground', 'count']);
        await expectEqualToMembers(opened, vm, fixture.registry, 'after the count waited');
      } finally { await opened.close(); }
    });

    onEmbedded('sends the count again in a repair, which leaves no record of it, and publishes nothing when the store keeps timing out on it', async () => {
      const { opened, read, counts, windowed, build } = await countTimingOut(0);
      const { fixture, adapter, context, extra, vm } = opened;
      const { wholeVm } = fixture.readGraphs;
      const membership = readGraphMembership(vm, fixture.registry, IDENTITY);
      const repair = () => repairReadGraph(windowed, vm, { joined: [extra[2]!], leaving: [], membership });
      /** The read graph goes dirty without the triples of `/r12`, as when that graph joins it. */
      const leaveOut = async () => {
        await markReadGraphDirty(context, wholeVm);
        await adapter.update!(`DELETE { GRAPH <${wholeVm}> { ?s ?p ?o } } WHERE { GRAPH <${extra[2]!}> { ?s ?p ?o } }`);
      };
      try {
        expect(await build()).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
        await leaveOut();
        Object.assign(counts, { sent: 0, timeouts: 2 });
        expect(await repair()).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
        // After one read of the graph.
        expect([counts.sent, read.restarts]).toEqual([3, 1]);
        await expectEqualToMembers(opened, vm, fixture.registry, 'after the repair');

        await leaveOut();
        Object.assign(counts, { sent: 0, timeouts: 3 });
        await expect(repair()).rejects.toMatchObject({ code: 'STORE_OPERATION_TIMEOUT' });
        expect([counts.sent, read.restarts]).toEqual([3, 2]);
        expect((await readStoredReadGraphRow(adapter, wholeVm)).row?.state).toBe('repairing');
        expect(await readStoredReadGraphBuildProgress(adapter, wholeVm)).toBeUndefined();
        // Only a full build goes on from there.
        expect(await repair()).toMatchObject({ outcome: 'lost', row: { state: 'repairing' } });
        const rebuilt = await build();
        expect(rebuilt).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
        expect(rebuilt.resumed).toBeUndefined();
        await expectEqualToMembers(opened, vm, fixture.registry, 'after the repair that failed and a full build');
      } finally { await opened.close(); }
    });

    onEmbedded('publishes nothing when the row moved on while the build counted, and the next build starts over', async () => {
      const { opened, counts, build } = await countTimingOut(0);
      const { fixture, adapter, context, copies, order, vm } = opened;
      const { wholeVm } = fixture.readGraphs;
      try {
        counts.during = () => markReadGraphDirty(context, wholeVm);
        expect(await build()).toMatchObject({ outcome: 'lost', row: { state: 'dirty' } });
        expect((await readStoredReadGraphRow(adapter, wholeVm)).row?.state).toBe('dirty');
        // Nothing after the graph it counted was copied under the row that moved on.
        expect(copies.batches.flat()).toEqual(order.slice(0, 6));
        copies.batches.length = 0;
        const rebuilt = await build();
        expect(rebuilt).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
        expect(rebuilt.resumed).toBeUndefined();
        await expectEqualToMembers(opened, vm, fixture.registry, 'after the build started over');
      } finally { await opened.close(); }
    });

    onEmbedded('ends as overtaken, not with the failure of its count, when the count times out under a row that moved on', async () => {
      const { opened, counts, build } = await countTimingOut(1);
      const { fixture, context, vm } = opened;
      try {
        counts.during = () => markReadGraphDirty(context, fixture.readGraphs.wholeVm);
        expect(await build()).toMatchObject({ outcome: 'lost', row: { state: 'dirty' } });
        expect(await build()).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
        expect(counts.sent).toBe(2);
        await expectEqualToMembers(opened, vm, fixture.registry, 'after the build started over');
      } finally { await opened.close(); }
    });

    onEmbedded('counts the saved copy toward the two-start limit when both counts fall short', async () => {
      const { opened, read, counts, build } = await countTimingOut(1);
      const { adapter, fixture } = opened;
      const lost = q('urn:s:big0', '"b0"', fixture.readGraphs.wholeVm);
      try {
        await expect(build()).rejects.toMatchObject({ code: 'STORE_OPERATION_TIMEOUT' });
        // Leave the row current. The saved copy and its one allowed retry
        // each lack a triple, so only the start limit can stop a third copy.
        await adapter.delete([lost]);
        counts.before = async () => {
          counts.before = () => adapter.delete([lost]);
        };
        await expect(build()).rejects.toThrow(/left 1 of its [0-9]+ triples out of the read graph, in each of 2 starts/);
        expect([counts.sent, read.restarts]).toEqual([3, 1]);
      } finally { await opened.close(); }
    });

    onEmbedded('ends as overtaken, not as a failed copy, when the count of its last start falls short under a row that moved on', async () => {
      const { opened, read, counts, build } = await countTimingOut(1);
      const { fixture, adapter, context, vm } = opened;
      const lost = q('urn:s:big0', '"b0"', fixture.readGraphs.wholeVm);
      try {
        await expect(build()).rejects.toMatchObject({ code: 'STORE_OPERATION_TIMEOUT' });
        // The count left due falls short, and so does the one after the second read, once the row moved on.
        await adapter.delete([lost]);
        counts.before = async () => {
          counts.before = async () => {
            await markReadGraphDirty(context, fixture.readGraphs.wholeVm);
            await adapter.delete([lost]);
          };
        };
        expect(await build()).toMatchObject({ outcome: 'lost', row: { state: 'dirty' } });
        expect([counts.sent, read.restarts]).toEqual([3, 1]);
        expect(await build()).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
        await expectEqualToMembers(opened, vm, fixture.registry, 'after the build started over');
      } finally { await opened.close(); }
    });

    it('sends the whole copy of a graph past the budget again, where the adapter reads no windows, when the store timed out on it', async () => {
      const opened = await open(22, 'generic');
      const { fixture, context, copies, extra, order, vm } = opened;
      try {
        // The store takes the one copy of `/r12`, and its answer comes too late.
        copies.send = async (graphs, send) => {
          await send();
          if (graphs.includes(extra[2]!) && copies.batches.filter((sent) => sent.includes(extra[2]!)).length === 1) {
            throw new StoreOperationTimeoutError({ backend, operation: 'update', outcome: 'indeterminate' });
          }
        };
        const result = await buildReadGraph({ ...context, batching: { ...context.batching, triplesPerCopy: 6 } }, vm);
        expect(result).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
        expect(copies.windows).toEqual([]);
        expect(copies.batches.flat()).toEqual([...order.slice(0, 7), extra[2], ...order.slice(7)]);
        await expectEqualToMembers(opened, vm, fixture.registry, 'after the whole copy went again');
      } finally { await opened.close(); }
    }, 180_000);

    it('sends a batch it cut to fit the copy budget again as half of what it sent, when the store timed out on it', async () => {
      const opened = await open();
      const { fixture, context, copies, order, vm } = opened;
      try {
        // The first eight listed graphs hold 18 triples, past a budget of 8: the batch is cut to `/1` and `/2`, which the
        // store times out on once.
        let timedOut = false;
        copies.send = (graphs, send) => {
          if (timedOut || graphs.length !== 2) return send();
          timedOut = true;
          return Promise.reject(new StoreOperationTimeoutError({ backend, operation: 'update', outcome: 'not_started' }));
        };
        const batching = { ...context.batching, graphsPerBatch: 8, maxGraphsPerBatch: 8, triplesPerCopy: 8 };
        expect(await buildReadGraph({ ...context, batching }, vm)).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
        expect(copies.batches.slice(0, 4)).toEqual([[order[0]], [order[1]], [order[2], order[3]], [order[2]]]);
        await expectEqualToMembers(opened, vm, fixture.registry, 'after a cut batch went again');
      } finally { await opened.close(); }
    }, 180_000);
  });
}
