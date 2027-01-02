import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReadGraphKey } from '@origintrail-official/dkg-core';
import { OxigraphStore } from '../src/adapters/oxigraph.js';
import { guardReadGraphPartition } from '../src/read-graph-partition-store.js';
import { readGraphCapabilitiesOf, streamingAdapterOf, type ReadGraphStreamingAdapter } from '../src/read-graph/adapter-contract.js';
import { READ_GRAPH_BUILD_PROGRESS_PREDICATE, readStoredReadGraphBuildProgress } from '../src/read-graph/build-progress.js';
import {
  ReadGraphBuildTrace, describeReadGraphBuildFailure, readGraphBuildFailureOf, type ReadGraphBuildFailure,
} from '../src/read-graph/build-trace.js';
import { ReadGraphBuilder } from '../src/read-graph/builder.js';
import { checkReadGraph } from '../src/read-graph/check.js';
import { memberGraphListingQuery } from '../src/read-graph/member-listing-query.js';
import { readGraphMarkJournalPath, readUnstoredReadGraphMarks, useReadGraphMarkJournal } from '../src/read-graph/mark-journal.js';
import { BlazegraphStore } from '../src/adapters/blazegraph.js';
import { listReadGraphMemberGraphs } from '../src/read-graph/member-listing.js';
import { readGraphMembership } from '../src/read-graph/membership.js';
import { wrapReadGraphLayer } from '../src/read-graph/read-graph-store.js';
import {
  buildReadGraph, markReadGraphDirty, readStoredReadGraphRow, repairReadGraph, type ReadGraphBatching, type ReadGraphJobContext,
} from '../src/read-graph/rebuild.js';
import {
  CURRENT_READ_GRAPH_VERSIONS, READ_GRAPH_STATE_PREDICATES, readGraphStateCompareAndSet, readGraphStateRowQuery, rebuildReadGraphFrom,
  type ReadGraphStateRow,
} from '../src/read-graph/state.js';
import {
  readGraphHeldTripleCount, readGraphHoldsTripleAsk, readGraphMemberStreamQuery, readGraphMemberTriplesWithin,
} from '../src/read-graph/statements.js';
import { startReadGraphs } from '../src/read-graph/startup.js';
import { noteReadGraphStoreRestored } from '../src/read-graph/store-restored.js';
import { StoreOperationTimeoutError } from '../src/store-operation-timeout.js';
import { StorePriorityScheduler, StoreSchedulerBusyError } from '../src/store-priority-scheduler.js';
import { registerStoreRecoveryGeneration } from '../src/store-recovery-generation.js';
import { noteStoreRequestFailure, type StoreRequestFailure } from '../src/store-request-failure.js';
import type { QueryResult, UpdateOptions } from '../src/triple-store.js';
import { copiedGraphs } from './helpers/read-graph-build-resume.js';
import { IDENTITY, memberData, streamAsBlazegraphDoes } from './helpers/read-graph-builder-qualification.js';
import { AGENT, layerFixture, q } from './helpers/read-graph-layer-conformance.js';

/** The embedded store, which may fail a request before it reaches the engine. */
class FailingStore extends OxigraphStore {
  failQuery: ((sparql: string) => Error | undefined) | undefined;
  failUpdate: ((sparql: string) => Error | undefined | Promise<Error | undefined>) | undefined;
  override async query(sparql: string, options?: Parameters<OxigraphStore['query']>[1]): Promise<QueryResult> {
    const error = this.failQuery?.(sparql);
    if (error) throw error;
    return super.query(sparql, options);
  }
  override async update(sparql: string, options?: UpdateOptions): Promise<void> {
    const error = await this.failUpdate?.(sparql);
    if (error) throw error;
    return super.update(sparql, options);
  }
}

/** One member graph per copy batch, two sends of each batch. */
const BATCHING: Partial<ReadGraphBatching> = { graphsPerBatch: 1, maxGraphsPerBatch: 1, pauseRatio: 0, checkpointMs: 0, retryDelayMs: 1, batchAttempts: 2 };
/** What the Blazegraph adapter and the node's store scheduler note about an update they gave up on, and about a query. */
const UPDATE: StoreRequestFailure = { storeOperation: 'update', queuedMs: 4, ranMs: 30_000, queryId: 'q-1', cancel: { outcome: 'answered', status: 200, ms: 6 } };
const QUERY: StoreRequestFailure = { storeOperation: 'query', queuedMs: 4, ranMs: 30_000 };

/** A store timeout of `operation`, as the Blazegraph adapter gives it, with what the store layer notes about it. */
function timeout(operation: 'query' | 'update'): StoreOperationTimeoutError {
  const error = new StoreOperationTimeoutError({ backend: 'blazegraph', operation, timeoutMs: 30_000, outcome: 'indeterminate' });
  noteStoreRequestFailure(error, operation === 'update' ? UPDATE : QUERY);
  return error;
}

/** What the node's store scheduler gives a request that waited for its turn for as long as it may: it was never sent. */
function expired(operation: 'query' | 'update'): StoreSchedulerBusyError {
  const error = new StoreSchedulerBusyError('queue_wait_timeout', 'background', 'storage.readGraphBuild', { storeOperation: operation });
  noteStoreRequestFailure(error, { storeOperation: operation, queuedMs: 10_001 });
  return error;
}
const queuedProbeTimeout = () => expired('query');

/** A copy by keys of `graph`: a window of a member graph past the copy budget. */
const keyedCopy = (sparql: string, graph: string) =>
  sparql.startsWith('INSERT { GRAPH <') && copiedGraphs(sparql) === undefined && sparql.includes(`GRAPH <${graph}> { ?s ?p ?o }`);

const stores: FailingStore[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

let sequence = 0;
/**
 * A context graph with four more verifiable-memory graphs of two triples each, `/r10` to `/r13`, whose whole
 * verifiable-memory read graph copies one member graph per batch: the root and `code` first, then the listed graphs.
 * With `large`, `/r12` holds that many triples more, each of its own subject. `reads` says how a copy reads a member
 * graph past the copy budget to take windows from: by pages as the embedded store does, in one streamed read as
 * Blazegraph does, or not at all, as one copy. With `serialUpdates` false, the engine may still apply an update whose
 * answer was lost, after a later one.
 */
async function open(large = 0, reads: 'pages' | 'streamed' | 'whole' = 'pages', serialUpdates = true) {
  const fixture = layerFixture(`failure-${sequence += 1}`);
  const adapter = new FailingStore();
  stores.push(adapter);
  if (reads === 'whole') {
    const { memberPages: _, ...capabilities } = readGraphCapabilitiesOf(adapter)!;
    Object.defineProperty(adapter, 'readGraphCapabilities', { value: capabilities });
  }
  if (reads === 'streamed') streamAsBlazegraphDoes(adapter);
  if (!serialUpdates) Object.defineProperty(adapter, 'readGraphCapabilities', { value: { ...readGraphCapabilitiesOf(adapter)!, serialUpdates } });
  const layer = wrapReadGraphLayer(adapter, { backend: 'oxigraph', readGraphs: { workingMemoryIdentity: IDENTITY } });
  const store = guardReadGraphPartition(layer);
  const extra = Array.from({ length: 4 }, (_, i) => `${fixture.root}/_verifiable_memory/${AGENT}/r${10 + i}`);
  const big = extra[2]!;
  await adapter.insert([
    ...fixture.facts, ...memberData(fixture),
    ...extra.flatMap((graph, i) => [q('urn:s:shared', '"both"', graph), q(`urn:s:r${i}`, `"r${i}"`, graph)]),
    ...Array.from({ length: large }, (_, i) => q(`urn:s:big${i}`, `"b${i}"`, big)),
  ]);
  const context: ReadGraphJobContext = { store, batching: BATCHING };
  const [vm] = fixture.keys as [ReadGraphKey];
  return { fixture, adapter, layer, store, context, extra, big, vm, wholeVm: fixture.readGraphs.wholeVm };
}

/** Build a read graph, which fails: where the build was when it failed. */
async function failure(context: ReadGraphJobContext, vm: ReadGraphKey): Promise<ReadGraphBuildFailure | undefined> {
  const error = await buildReadGraph(context, vm).then(() => { throw new Error('the build did not fail'); }, (failed: unknown) => failed);
  expect(error).toBeInstanceOf(Error);
  return readGraphBuildFailureOf(error);
}

const none = { earlier: [], earlierCount: 0 };

describe('a read-graph build that fails says where', () => {
  it('in the registry refresh', async () => {
    const { adapter, context, vm } = await open();
    // A build first reads the registry of its context graph.
    adapter.failQuery = () => timeout('query');
    expect(await failure(context, vm)).toEqual({ step: 'registry refresh', request: QUERY, ...none });
  });

  it('in a state transition, with the change', async () => {
    const { adapter, context, vm } = await open();
    // The creation of the row: a change that needs the state graph to hold no field of it.
    adapter.failUpdate = (sparql) => (sparql.includes('?existingState') ? timeout('update') : undefined);
    expect(await failure(context, vm)).toEqual({ step: 'state transition', batch: { action: 'create' }, request: UPDATE, ...none });
  });

  it('keeps the failed change when reading its result also times out', async () => {
    const { adapter, context, vm } = await open();
    adapter.failUpdate = (sparql) => {
      if (!sparql.includes('?existingState')) return undefined;
      adapter.failQuery = () => timeout('query');
      return timeout('update');
    };
    expect(await failure(context, vm)).toEqual({
      step: 'state transition', batch: { action: 'create' }, request: QUERY,
      earlier: [{ step: 'state transition', action: 'create', request: UPDATE }], earlierCount: 1,
    });
  });

  it('keeps the failed change when verification finds a damaged state row', async () => {
    const { adapter, context, fixture, vm, wholeVm } = await open();
    adapter.failUpdate = async (sparql) => {
      if (!sparql.includes('?existingState')) return undefined;
      await adapter.insert([{ subject: wholeVm, predicate: READ_GRAPH_STATE_PREDICATES.state,
        object: '"building"', graph: `${fixture.root}/_~read/state` }]);
      return timeout('update');
    };
    expect(await failure(context, vm)).toEqual({
      step: 'state transition', batch: { action: 'create' },
      earlier: [{ step: 'state transition', action: 'create', request: UPDATE }], earlierCount: 1,
    });
  });

  it('in the read of a record of progress', async () => {
    const { adapter, context, extra, vm } = await open();
    // A build that stops at a copy leaves its row building, and a record that the next build reads.
    adapter.failUpdate = (sparql) => (copiedGraphs(sparql)?.includes(extra[1]!) ? new Error('connection reset') : undefined);
    await expect(buildReadGraph(context, vm)).rejects.toThrow('connection reset');
    adapter.failUpdate = undefined;
    adapter.failQuery = (sparql) => (sparql.includes(READ_GRAPH_BUILD_PROGRESS_PREDICATE) ? timeout('query') : undefined);
    expect(await failure(context, vm)).toEqual({ step: 'progress record', batch: { action: 'read' }, request: QUERY, ...none });
  });

  it('in a drop batch, with its limit and its send, and the sends before it', async () => {
    const { adapter, context, vm, wholeVm } = await open();
    expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done' });
    await markReadGraphDirty(context, wholeVm);
    adapter.failUpdate = (sparql) => (sparql.startsWith(`DELETE { GRAPH <${wholeVm}> { ?s ?p ?o } }`) ? timeout('update') : undefined);
    // The second send of the batch holds half the first.
    expect(await failure({ ...context, batching: { ...BATCHING, triplesPerDrop: 4_000 } }, vm)).toEqual({
      step: 'drop', batch: { limit: 2_000, send: [2, 2] }, request: UPDATE, earlier: [{ step: 'drop', request: UPDATE }], earlierCount: 1,
    });
  });

  it('in the check of a drop for triples left', async () => {
    const { adapter, context, vm, wholeVm } = await open();
    adapter.failQuery = (sparql) => (sparql === readGraphHoldsTripleAsk(wholeVm) ? timeout('query') : undefined);
    expect(await failure(context, vm)).toEqual({ step: 'drop', batch: { action: 'emptiness check' }, request: QUERY, ...none });
  });

  it('continues the same rebuild after the scheduler timed out a drop probe before dispatch', async () => {
    const { adapter, context, vm, wholeVm } = await open();
    await buildReadGraph(context, vm);
    await markReadGraphDirty(context, wholeVm);
    let probes = 0;
    const updates: string[] = [];
    adapter.failUpdate = (sparql) => { updates.push(sparql); return undefined; };
    let atTimeout = -1;
    adapter.failQuery = (sparql) => {
      if (sparql !== readGraphHoldsTripleAsk(wholeVm)) return undefined;
      if (++probes === 2) {
        atTimeout = updates.length;
        return queuedProbeTimeout();
      }
      if (probes === 3) expect(updates).toHaveLength(atTimeout);
      return undefined;
    };
    const result = await buildReadGraph({ ...context, batching: { ...BATCHING, triplesPerDrop: 2 } }, vm);
    expect(result).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
    expect(probes).toBeGreaterThan(3);
  });

  it('recovers when a real scheduler frees its only slot after the probe expires', async () => {
    const { adapter, context, vm, wholeVm } = await open();
    const scheduler = new StorePriorityScheduler({ maxConcurrent: 1, queueWaitTimeoutMs: 10 });
    let release!: () => void;
    const occupied = scheduler.run('normal', 'other', () => new Promise<void>(resolve => { release = resolve; }));
    const query = adapter.query.bind(adapter);
    let tries = 0;
    let dispatched = 0;
    adapter.query = async (sparql, options) => {
      if (sparql !== readGraphHoldsTripleAsk(wholeVm)) return query(sparql, options);
      tries++;
      try {
        return await scheduler.run('background', 'storage.readGraphBuild', () => {
          dispatched++;
          return query(sparql, options);
        }, options?.signal, { storeOperation: 'query' });
      } finally {
        release();
      }
    };
    try {
      expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
      expect([tries, dispatched]).toEqual([2, 1]);
    } finally {
      release();
      await occupied;
    }
  });

  it('stops before retrying a probe if the build lost its generation', async () => {
    const { adapter, context, vm, wholeVm, layer } = await open();
    let probes = 0;
    adapter.failQuery = (sparql) => {
      if (sparql !== readGraphHoldsTripleAsk(wholeVm)) return undefined;
      probes++;
      layer.runtime.mirror.remove(wholeVm);
      return queuedProbeTimeout();
    };
    expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'lost' });
    expect(probes).toBe(1);
  });

  it('bounds drop probe retries and reports the earlier queue wait', async () => {
    const { adapter, context, vm, wholeVm } = await open();
    let probes = 0;
    adapter.failQuery = (sparql) => {
      if (sparql !== readGraphHoldsTripleAsk(wholeVm)) return undefined;
      probes++;
      return queuedProbeTimeout();
    };
    expect(await failure(context, vm)).toMatchObject({
      step: 'drop', batch: { action: 'emptiness check' }, earlierCount: 1,
      earlier: [{ step: 'drop', action: 'emptiness check', request: { queuedMs: 10_001 } }],
    });
    expect(probes).toBe(2);
  });

  it.each(['queue full', 'wrong operation', 'untyped', 'aborted'] as const)('does not retry a drop probe for %s', async (kind) => {
    const { adapter, context, vm, wholeVm } = await open();
    const controller = new AbortController();
    let probes = 0;
    adapter.failQuery = (sparql) => {
      if (sparql !== readGraphHoldsTripleAsk(wholeVm)) return undefined;
      probes++;
      if (kind === 'queue full') return new StoreSchedulerBusyError('queue_full', 'background', 'probe', { storeOperation: 'query' });
      if (kind === 'wrong operation') return new StoreSchedulerBusyError('queue_wait_timeout', 'background', 'probe', { storeOperation: 'update' });
      if (kind === 'untyped') return new Error(queuedProbeTimeout().message);
      controller.abort();
      return queuedProbeTimeout();
    };
    await expect(buildReadGraph({ ...context, signal: controller.signal }, vm)).rejects.toThrow();
    expect(probes).toBe(1);
  });

  it('distinguishes a periodic row check from a drop request', async () => {
    const { adapter, context, vm, wholeVm } = await open(40);
    await buildReadGraph(context, vm);
    await markReadGraphDirty(context, wholeVm);
    const rowQuery = readGraphStateRowQuery(wholeVm);
    let dropping = false;
    adapter.failQuery = (sparql) => {
      if (sparql === readGraphHoldsTripleAsk(wholeVm)) dropping = true;
      return dropping && sparql === rowQuery ? timeout('query') : undefined;
    };
    expect(await failure({ ...context, batching: { ...BATCHING, triplesPerDrop: 1 } }, vm)).toEqual({
      step: 'drop', batch: { action: 'row check' }, request: QUERY, ...none,
    });
  });

  it('in the listing of the member graphs', async () => {
    const { adapter, context, vm, wholeVm } = await open();
    // The listing is the first request after the drop of the empty read graph, which a check ends.
    let dropped = false;
    adapter.failQuery = (sparql) => {
      if (dropped) return timeout('query');
      dropped = sparql === readGraphHoldsTripleAsk(wholeVm);
      return undefined;
    };
    expect(await failure(context, vm)).toEqual({ step: 'member listing', request: QUERY, ...none });
  });

  it('in a copy of a constant graph, with the triples counted for it', async () => {
    const { adapter, context, fixture, vm } = await open();
    adapter.failUpdate = (sparql) => (copiedGraphs(sparql)?.includes(fixture.root) ? timeout('update') : undefined);
    // The root holds three triples of member data.
    expect(await failure(context, vm)).toEqual({
      step: 'copy of constant graphs', batch: { graphs: 1, triples: 3, send: [2, 2] }, request: UPDATE,
      earlier: [{ step: 'copy of constant graphs', request: UPDATE }], earlierCount: 1,
    });
  });

  it('in a copy of listed graphs whose count timed out, before any triples were counted for it', async () => {
    const { adapter, context, extra, vm } = await open();
    adapter.failQuery = (sparql) => (sparql === readGraphMemberTriplesWithin([extra[1]!], 50_001) ? timeout('query') : undefined);
    expect(await failure(context, vm)).toEqual({
      step: 'copy of listed graphs', batch: { graphs: 1, send: [2, 2] }, request: QUERY,
      earlier: [{ step: 'copy of listed graphs', request: QUERY }], earlierCount: 1,
    });
  });

  it.each([false, true])('uses one scoped Blazegraph query even when the full store inventory is too large (wrapped=%s)', async wrapped => {
    const { fixture, vm, wholeVm, extra } = await open();
    const membership = readGraphMembership(vm, fixture.registry, IDENTITY);
    const backend = new BlazegraphStore('http://blazegraph.invalid/sparql');
    const inventory = vi.spyOn(backend, 'readGraphInventory').mockRejectedValue(new Error('too large'));
    const query = vi.spyOn(backend, 'query').mockResolvedValue({ type: 'bindings', bindings: [{ g: extra[0]! }] });
    const store = wrapped ? guardReadGraphPartition(backend) : backend;
    expect(store.readGraphInventory).toBeDefined();
    const { listed } = await listReadGraphMemberGraphs(store, wholeVm, membership, {});
    expect(listed).toEqual([extra[0]]);
    expect(inventory).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]![0]).toBe(memberGraphListingQuery(backend, fixture.root));
  });

  it.each(['catalog', 'prefix'] as const)('honors the declared cost of a wrapped %s read on other stores', async scope => {
    const { fixture, vm, wholeVm, extra } = await open();
    const membership = readGraphMembership(vm, fixture.registry, IDENTITY);
    const names = [extra[0]!];
    const readGraphInventory = vi.fn(async () => ({ graphs: names, materializedBytes: Buffer.byteLength(JSON.stringify(names)) }));
    const backend = Object.assign(new OxigraphStore(), { graphPrefixReadScope: scope, readGraphInventory });
    const query = vi.spyOn(backend, 'query').mockResolvedValue({ type: 'bindings', bindings: [{ g: names[0]! }] });
    try {
      const result = await listReadGraphMemberGraphs(guardReadGraphPartition(backend), wholeVm, membership, {});
      expect(result.listed).toEqual(names);
      if (scope === 'catalog') {
        expect(query.mock.calls.map(([sparql]) => sparql)).toEqual([memberGraphListingQuery(backend, fixture.root)]);
        expect(readGraphInventory).not.toHaveBeenCalled();
      } else {
        expect(query).not.toHaveBeenCalled();
        expect(readGraphInventory).toHaveBeenCalled();
      }
    } finally {
      await backend.close();
    }
  });

  it.each(['catalog', 'prefix'] as const)('keeps a decorator’s %s override and reads its own members', async scope => {
    const { fixture, vm, wholeVm, extra } = await open();
    const membership = readGraphMembership(vm, fixture.registry, IDENTITY);
    const inner = Object.assign(new OxigraphStore(), {
      graphPrefixReadScope: scope === 'prefix' ? 'catalog' as const : 'prefix' as const,
      readGraphInventory: vi.fn(async () => ({ graphs: [], materializedBytes: 2 })),
    });
    const innerQuery = vi.spyOn(inner, 'query');
    const graphs = [extra[0]!];
    const outer = Object.assign(guardReadGraphPartition(inner), { graphPrefixReadScope: scope });
    const inventory = vi.spyOn(outer, 'readGraphInventory').mockResolvedValue({
      graphs, materializedBytes: Buffer.byteLength(JSON.stringify(graphs)),
    });
    const query = vi.spyOn(outer, 'query').mockResolvedValue({ type: 'bindings', bindings: [{ g: graphs[0]! }] });
    try {
      const result = await listReadGraphMemberGraphs(outer, wholeVm, membership, {});
      expect(result.listed).toEqual(graphs);
      if (scope === 'catalog') {
        expect(query.mock.calls.map(([sparql]) => sparql)).toEqual([memberGraphListingQuery(outer, fixture.root)]);
        expect(inventory).not.toHaveBeenCalled();
      } else {
        expect(query).not.toHaveBeenCalled();
        expect(inventory).toHaveBeenCalled();
      }
      expect(innerQuery).not.toHaveBeenCalled();
      expect(inner.readGraphInventory).not.toHaveBeenCalled();
    } finally {
      await inner.close();
    }
  });

  it('reports the smaller graph count when a second size probe times out', async () => {
    const { adapter, context, fixture, vm, wholeVm } = await open();
    const membership = readGraphMembership(vm, fixture.registry, IDENTITY);
    const { listed } = await listReadGraphMemberGraphs(adapter, wholeVm, membership, {});
    expect(listed).toHaveLength(7);
    const secondProbe = readGraphMemberTriplesWithin(listed.slice(0, 4), 5);
    adapter.failQuery = (sparql) => (sparql === secondProbe ? timeout('query') : undefined);
    const batching = { ...BATCHING, graphsPerBatch: 8, maxGraphsPerBatch: 8, triplesPerCopy: 4, batchAttempts: 1 };
    expect(await failure({ ...context, batching }, vm)).toEqual({
      step: 'copy of listed graphs', batch: { graphs: 4, send: [1, 1] }, request: QUERY, ...none,
    });
  });

  it('with the records of progress that did not land before it', async () => {
    const { adapter, context, extra, vm } = await open();
    let records = 0;
    adapter.failUpdate = (sparql) => {
      if (sparql.includes(READ_GRAPH_BUILD_PROGRESS_PREDICATE) && sparql.includes('INSERT') && (records += 1) === 1) return timeout('update');
      return copiedGraphs(sparql)?.includes(extra[1]!) ? new Error('connection reset') : undefined;
    };
    // An error that is no timeout ends the build at its first send, and the store noted nothing about it.
    expect(await failure(context, vm)).toEqual({
      step: 'copy of listed graphs', batch: { graphs: 1, triples: 2, send: [1, 2] },
      earlier: [{ step: 'progress record', action: 'write', request: UPDATE }], earlierCount: 1,
    });
  });

  it('with a change of its row that landed though its request failed', async () => {
    const { adapter, context, extra, vm } = await open();
    let created = false;
    adapter.failUpdate = async (sparql) => {
      if (sparql.includes('?existingState') && !created) {
        created = true;
        // The store runs the creation, and its answer comes too late.
        await OxigraphStore.prototype.update.call(adapter, sparql);
        return timeout('update');
      }
      return copiedGraphs(sparql)?.includes(extra[1]!) ? new Error('connection reset') : undefined;
    };
    expect((await failure(context, vm))?.earlier).toEqual([{ step: 'state transition', action: 'create', request: UPDATE }]);
  });

  for (const reads of ['pages', 'streamed'] as const) {
    it(`in a window of a member graph past the copy budget, with its place in the graph (${reads} reads)`, async () => {
      const { adapter, context, big, vm } = await open(22, reads);
      // Windows of six triples, each one copy: the third, from the graph's thirteenth triple, times out.
      let windows = 0;
      adapter.failUpdate = (sparql) => (keyedCopy(sparql, big) && (windows += 1) >= 3 ? timeout('update') : undefined);
      expect(await failure({ ...context, batching: { ...BATCHING, triplesPerCopy: 6 } }, vm)).toEqual({
        step: 'member window', batch: { graph: big, window: { number: 3, from: 12 }, triples: 6, send: [2, 2] }, request: UPDATE,
        earlier: [{ step: 'member window', request: UPDATE }], earlierCount: 1,
      });
    });
  }

  it('in the count that ends a streamed copy of a member graph, after its last window', async () => {
    const { adapter, context, big, vm, wholeVm } = await open(22, 'streamed');
    // Each window is copied; the count of the graph's triples the read graph holds times out, and is left to the next build.
    adapter.failQuery = (sparql) => (sparql === readGraphHeldTripleCount(wholeVm, big) ? timeout('query') : undefined);
    expect(await failure({ ...context, batching: { ...BATCHING, triplesPerCopy: 6 } }, vm)).toEqual({
      step: 'member window', batch: { action: 'count after the last window', graph: big }, request: QUERY, earlier: [], earlierCount: 0,
    });
  });

  it('in the one copy of a member graph past the copy budget, where the store reads no windows', async () => {
    const { adapter, context, big, vm } = await open(22, 'whole');
    adapter.failUpdate = (sparql) => (copiedGraphs(sparql)?.includes(big) ? timeout('update') : undefined);
    expect(await failure({ ...context, batching: { ...BATCHING, triplesPerCopy: 6 } }, vm)).toEqual({
      step: 'member window', batch: { graph: big, send: [2, 2] }, request: UPDATE, earlier: [{ step: 'member window', request: UPDATE }], earlierCount: 1,
    });
  });

  it('with a streamed read of a member graph that broke off before it', async () => {
    const { adapter, context, big, extra, vm } = await open(22, 'streamed');
    // The first read of the large graph breaks off after its first rows; the copy reads it again and goes on.
    const streamSelect = streamingAdapterOf(adapter)!.streamSelect.bind(adapter);
    let broken = false;
    const breaking: Pick<ReadGraphStreamingAdapter, 'streamSelect'> = {
      async streamSelect(sparql, options) {
        const stream = await streamSelect(sparql, options);
        if (sparql !== readGraphMemberStreamQuery(big) || broken) return stream;
        broken = true;
        return {
          read: async (size, consume) => {
            await stream.read(size, async (rows) => consume(rows.slice(0, 3)));
            throw timeout('query');
          },
          cancel: () => stream.cancel(),
        };
      },
    };
    Object.assign(adapter, breaking);
    adapter.failUpdate = (sparql) => (copiedGraphs(sparql)?.includes(extra[3]!) ? new Error('connection reset') : undefined);
    expect(await failure({ ...context, batching: { ...BATCHING, triplesPerCopy: 6 } }, vm)).toMatchObject({
      step: 'copy of listed graphs', earlier: [{ step: 'member window', action: 'read', request: QUERY }], earlierCount: 1,
    });
    expect(broken).toBe(true);
  });

  for (const failureAt of ['reopen', 'read'] as const) {
    it(`reports the stream ${failureAt} that failed after a successful window`, async () => {
      const { adapter, context, big, vm } = await open(22, 'streamed');
      const streamSelect = streamingAdapterOf(adapter)!.streamSelect.bind(adapter);
      let reads = 0;
      const breaking: Pick<ReadGraphStreamingAdapter, 'streamSelect'> = {
        async streamSelect(sparql, options) {
          if (sparql !== readGraphMemberStreamQuery(big)) return streamSelect(sparql, options);
          if (reads > 0 && failureAt === 'reopen') throw timeout('query');
          const stream = await streamSelect(sparql, options);
          return {
            async read(size, consume) {
              // Seven rows let one six-triple window finish. Later reads break before a copy.
              const rowsBeforeBreak = reads++ === 0 ? 7 : 3;
              await stream.read(size, async (rows) => consume(rows.slice(0, rowsBeforeBreak)));
              throw timeout('query');
            },
            cancel: () => stream.cancel(),
          };
        },
      };
      Object.assign(adapter, breaking);
      const detail = await failure({ ...context, batching: { ...BATCHING, triplesPerCopy: 6, batchAttempts: 1 } }, vm);
      expect(detail?.batch).toEqual({ graph: big, action: failureAt, send: [1, 1] });
      expect(detail?.request).toEqual(QUERY);
      expect(detail?.earlierCount).toBe(failureAt === 'reopen' ? 1 : 2);
    });
  }

  it('in the publication of its row', async () => {
    const { adapter, context, vm } = await open();
    adapter.failUpdate = (sparql) => (sparql.includes('INSERT { GRAPH <') && sparql.includes('readGraphState> "ready"') ? timeout('update') : undefined);
    expect(await failure(context, vm)).toEqual({ step: 'publish', request: UPDATE, ...none });
  });

  it('at the end of the builder\'s warning, while its status keeps the message alone', async () => {
    const { adapter, extra, store, vm, wholeVm } = await open();
    adapter.failUpdate = (sparql) => (copiedGraphs(sparql)?.includes(extra[1]!) ? timeout('update') : undefined);
    const warnings: string[] = [];
    const builder = new ReadGraphBuilder({ store, wanted: () => [vm], batching: BATCHING, intervalMs: 60_000, warn: (line) => warnings.push(line) });
    builder.start();
    await builder.whenIdle();
    const retrying = builder.status().retrying;
    await builder.close();
    const update = 'queryId q-1, cancel sent and answered with HTTP 200 after 6 ms';
    expect(warnings).toEqual([
      `Read graph ${wholeVm} could not be built: blazegraph update exceeded its store deadline after 30000ms (step: copy of listed graphs; `
      + 'batch: 1 member graph(s), 2 triple(s) counted, send 2 of 2; '
      + `request: the update ran 30000 ms after 4 ms in the node's store queue, ${update}; `
      + `earlier: 1 failure(s) the job went on from: copy of listed graphs [${update}])`,
    ]);
    expect(retrying).toMatchObject([{ readGraph: wholeVm, error: 'blazegraph update exceeded its store deadline after 30000ms' }]);
  });

  it('in a build that a start-up let go on from its record, as in any build', async () => {
    const { adapter, context, extra, fixture, layer, vm } = await open();
    const dataDir = mkdtempSync(join(tmpdir(), 'read-graph-failure-'));
    dirs.push(dataDir);
    // The data directory's journal takes the marks the store refuses, as a start-up in it makes it.
    useReadGraphMarkJournal(layer.runtime, dataDir);
    // The build stops at the copy of `/r11` with an error that is no timeout, and leaves its record.
    adapter.failUpdate = (sparql) => (copiedGraphs(sparql)?.includes(extra[1]!) ? new Error('connection reset') : undefined);
    await expect(buildReadGraph({ ...context, dataDir }, vm)).rejects.toThrow('connection reset');
    // A new process over the same store, whose start-up lets the build go on.
    const next = guardReadGraphPartition(wrapReadGraphLayer(adapter, { backend: 'oxigraph', readGraphs: { workingMemoryIdentity: IDENTITY } }));
    const logs: string[] = [];
    await startReadGraphs(next, { dataDir, maintains: (key) => key.scope.contextGraphId === fixture.contextGraphId, log: (line) => logs.push(line) });
    expect(logs).toContain('1 read-graph build(s) an earlier process left go on where they stopped');
    // The build goes on from `/r11`, and the copy of `/r12` times out.
    const copied: string[] = [];
    adapter.failUpdate = (sparql) => {
      copied.push(...(copiedGraphs(sparql) ?? []));
      return copiedGraphs(sparql)?.includes(extra[2]!) ? timeout('update') : undefined;
    };
    expect(await failure({ store: next, dataDir, batching: BATCHING }, vm)).toEqual({
      step: 'copy of listed graphs', batch: { graphs: 1, triples: 2, send: [2, 2] }, request: UPDATE,
      earlier: [{ step: 'copy of listed graphs', request: UPDATE }], earlierCount: 1,
    });
    expect(copied).toEqual([extra[1], extra[2], extra[2]]);
  });
});

describe('a read-graph build whose request expires in the store queue', () => {
  const counts = (graph: string, budget: number) => readGraphMemberTriplesWithin([graph], budget + 1);

  for (const serialUpdates of [true, false]) {
    it(`sends the copy batch again, whether its count or its copy expired (${serialUpdates ? 'updates one at a time' : 'updates side by side'})`, async () => {
      const { adapter, context, extra, layer, store, vm, wholeVm } = await open(0, 'pages', serialUpdates);
      // The count of `/r10` expires once, then the copy of `/r11` does.
      const sent = { counts: 0, copies: 0 };
      const generations = new Set<number | undefined>();
      adapter.failQuery = (sparql) => {
        if (sparql !== counts(extra[0]!, 6)) return undefined;
        generations.add(layer.runtime.mirror.get(wholeVm)?.generation);
        return (sent.counts += 1) === 1 ? expired('query') : undefined;
      };
      adapter.failUpdate = (sparql) => (copiedGraphs(sparql)?.includes(extra[1]!) && (sent.copies += 1) === 1 ? expired('update') : undefined);
      const result = await buildReadGraph({ ...context, batching: { ...BATCHING, triplesPerCopy: 6 } }, vm);
      expect(result).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
      expect(sent).toEqual({ counts: 2, copies: 2 });
      // Nothing was sent whose outcome is unknown, so the row was not marked dirty on the way.
      expect([...generations]).toEqual([result.row!.generation]);
      expect(await checkReadGraph(store, wholeVm, 'full')).toMatchObject({ outcome: 'consistent' });
    });
  }

  it('goes on with the same read of a large member graph after a window of it, or the opening of the read, expired', async () => {
    const { adapter, context, big, store, vm, wholeVm } = await open(22, 'streamed');
    const streamSelect = streamingAdapterOf(adapter)!.streamSelect.bind(adapter);
    const seen = { opened: 0, read: 0, windows: 0 };
    const opening: Pick<ReadGraphStreamingAdapter, 'streamSelect'> = {
      async streamSelect(sparql, options) {
        if (sparql !== readGraphMemberStreamQuery(big)) return streamSelect(sparql, options);
        if ((seen.opened += 1) === 1) throw expired('query');
        seen.read += 1;
        return streamSelect(sparql, options);
      },
    };
    Object.assign(adapter, opening);
    // Four windows of six triples, each one copy: the third expires once.
    adapter.failUpdate = (sparql) => (keyedCopy(sparql, big) && (seen.windows += 1) === 3 ? expired('update') : undefined);
    expect(await buildReadGraph({ ...context, batching: { ...BATCHING, triplesPerCopy: 6 } }, vm)).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
    expect(seen).toEqual({ opened: 2, read: 1, windows: 5 });
    expect(await checkReadGraph(store, wholeVm, 'full')).toMatchObject({ outcome: 'consistent' });
  });

  it('sends the drop batch again', async () => {
    const { adapter, context, store, vm, wholeVm } = await open();
    await buildReadGraph(context, vm);
    await markReadGraphDirty(context, wholeVm);
    let drops = 0;
    adapter.failUpdate = (sparql) => {
      if (!sparql.includes(`GRAPH <${wholeVm}> { ?s ?p ?o }`) || !/LIMIT \d+ \}/.test(sparql)) return undefined;
      return (drops += 1) === 1 ? expired('update') : undefined;
    };
    expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
    expect(drops).toBe(2);
    expect(await checkReadGraph(store, wholeVm, 'full')).toMatchObject({ outcome: 'consistent' });
  });

  const idle = { ackInflight: 0, normalInflight: 0, backgroundInflight: 0, ackQueued: 0, backgroundQueued: 0, maxConcurrent: 4, ackReservedSlots: 0 };

  it('waits for the foreground work in the store\'s queue before it sends the batch again', async () => {
    const { adapter, context, extra, store, vm } = await open();
    // As the copy of `/r11` expires, three looks at the store's queue find foreground work in it.
    let queued = 0;
    const waiting: number[] = [];
    Object.assign(store, { getPressureSnapshot: () => ({ ...idle, normalQueued: queued > 0 ? queued-- : 0 }) });
    adapter.failUpdate = (sparql) => {
      if (!copiedGraphs(sparql)?.includes(extra[1]!)) return undefined;
      if (waiting.push(queued) > 1) return undefined;
      queued = 3;
      return expired('update');
    };
    expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
    expect(waiting).toEqual([0, 0]);
  });

  it('lets a write to a member graph go first, which waits for the lock', async () => {
    const { adapter, context, extra, store, vm, wholeVm } = await open();
    const order: string[] = [];
    // As the copy of `/r11` expires, a write to a graph copied before it joins the store's queue, and leaves it once it has landed.
    let normalQueued = 0;
    let write: Promise<unknown> | undefined;
    Object.assign(store, { getPressureSnapshot: () => ({ ...idle, normalQueued }) });
    adapter.failUpdate = (sparql) => {
      if (!copiedGraphs(sparql)?.includes(extra[1]!)) return undefined;
      order.push('copy');
      if (write !== undefined) return undefined;
      normalQueued = 1;
      write = store.insert([q('urn:s:meanwhile', '"meanwhile"', extra[0]!)]).then(() => { order.push('write'); normalQueued = 0; });
      return expired('update');
    };
    expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
    await write;
    expect(order).toEqual(['copy', 'write', 'copy']);
    expect((await adapter.query(`ASK { GRAPH <${wholeVm}> { <urn:s:meanwhile> ?p "meanwhile" } }`))).toEqual({ type: 'boolean', value: true });
    expect(await checkReadGraph(store, wholeVm, 'full')).toMatchObject({ outcome: 'consistent' });
  });

  /** The state that a change of the row writes; `undefined` for any other update. */
  const changeTo = (sparql: string) => /INSERT \{ GRAPH <[^>]*\/_~read\/state> \{[^}]*readGraphState> "([a-z]+)"/.exec(sparql)?.[1];
  /** Has an update land whose request then fails. */
  const land = (adapter: FailingStore, sparql: string) => OxigraphStore.prototype.update.call(adapter, sparql);

  it.each([1, 2])('restores an absent first row when creation expires with %i attempts', async attempts => {
    const { adapter, context, fixture, layer, vm, wholeVm } = await open();
    let starts = 0;
    adapter.failUpdate = sparql => changeTo(sparql) === 'building' && ++starts === 1 ? expired('update') : undefined;
    const run = buildReadGraph({ ...context, batching: { ...BATCHING, batchAttempts: attempts } }, vm);
    if (attempts === 1) {
      await expect(run).rejects.toThrow(/queue wait timeout/);
      expect(layer.runtime.mirror.get(wholeVm)).toBeUndefined();
      expect(await adapter.query(`ASK { GRAPH <${fixture.root}/_~read/state> { <${wholeVm}> ?p ?o } }`))
        .toMatchObject({ type: 'boolean', value: false });
    } else {
      expect(await run).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
      expect(layer.runtime.mirror.get(wholeVm)?.state).toBe('ready');
    }
    expect(starts).toBe(attempts);
  });

  /** The store of {@link open}, where a build failed at its copy of `/r11` and left a record of the five member graphs before. */
  async function interrupted() {
    const opened = await open();
    const { adapter, context, extra, layer, vm } = opened;
    const dataDir = mkdtempSync(join(tmpdir(), 'read-graph-expired-'));
    dirs.push(dataDir);
    useReadGraphMarkJournal(layer.runtime, dataDir);
    const checkpointed = new Set<string>();
    const fails = (sparql: string) => (copiedGraphs(sparql)?.includes(extra[1]!) ? new Error('connection reset') : undefined);
    adapter.failUpdate = sparql => {
      const error = fails(sparql);
      if (!error) for (const graph of copiedGraphs(sparql) ?? []) checkpointed.add(graph);
      return error;
    };
    await expect(buildReadGraph(context, vm)).rejects.toThrow('connection reset');
    adapter.failUpdate = undefined;
    return { ...opened, dataDir, fails, checkpointed, notedMark: () => existsSync(readGraphMarkJournalPath(dataDir)) };
  }

  it('publishes its row after the change, and then the read that confirms it, expired, and lets a write go between two tries', async () => {
    const { adapter, context, extra, store, vm, wholeVm } = await open();
    const order: string[] = [];
    const writes: Promise<unknown>[] = [];
    // The write waits for the read graph's lock, which the publication holds as its request expires.
    const write = (during: string) => writes.push(store.insert([q(`urn:s:${during}`, '"meanwhile"', extra[0]!)]).then(() => order.push(`write during the ${during}`)));
    const first = (request: string, operation: 'query' | 'update') => {
      order.push(request);
      if (order.filter((name) => name === request).length > 1) return undefined;
      write(request);
      return expired(operation);
    };
    adapter.failUpdate = (sparql) => (changeTo(sparql) === 'ready' ? first('change', 'update') : undefined);
    adapter.failQuery = (sparql) => (order.at(-1) === 'change' && sparql === readGraphStateRowQuery(wholeVm) ? first('read', 'query') : undefined);
    expect(await buildReadGraph({ ...context, batching: { ...BATCHING, batchAttempts: 3 } }, vm)).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
    // A change that was never sent is not read back.
    expect(order).toEqual(['change', 'write during the change', 'change', 'read', 'write during the read', 'change', 'read']);
    await Promise.all(writes);
    expect(await checkReadGraph(store, wholeVm, 'full')).toMatchObject({ outcome: 'consistent' });
  });

  it('is not published again when a dirty mark that never reached the store comes between two tries of its publication', async () => {
    const { adapter, context, layer, vm, wholeVm } = await open();
    const changes: string[] = [];
    let marked: Promise<string> | undefined;
    adapter.failUpdate = (sparql) => {
      const to = changeTo(sparql);
      if (to === 'ready' || to === 'dirty') changes.push(to);
      return to === 'dirty' ? expired('update') : undefined;
    };
    adapter.failQuery = (sparql) => {
      if (changes.length !== 1 || marked !== undefined || sparql !== readGraphStateRowQuery(wholeVm)) return undefined;
      // The mark waits for the lock that the publication holds as the read that confirms it expires.
      marked = markReadGraphDirty(context, wholeVm).then(() => 'stored', String);
      return expired('query');
    };
    expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'lost' });
    expect(await marked).toContain('queue wait timeout');
    expect(changes).toEqual(['ready', 'dirty']);
    // The store says that it is ready, and this process serves nothing from it.
    expect((await readStoredReadGraphRow(adapter, wholeVm)).row?.state).toBe('ready');
    expect(layer.runtime.mirror.get(wholeVm)?.state).toBe('dirty');
  });

  it('starts a rebuild from its record in one change, after each request of the start expired in turn, and lets a write go between two tries', async () => {
    const { adapter, context, extra, fails, notedMark, store, vm, wholeVm } = await interrupted();
    const sends: string[] = [];
    const writes: Promise<unknown>[] = [];
    let changed = false;
    const first = (request: string, operation: 'query' | 'update') => {
      sends.push(request);
      if (sends.filter((name) => name === request).length > 1) return undefined;
      // The write waits for the read graph's lock, which the start holds as its request expires.
      writes.push(store.insert([q(`urn:s:during${writes.length}`, '"meanwhile"', extra[0]!)]).then(() => sends.push('write')));
      return expired(operation);
    };
    adapter.failUpdate = (sparql) => {
      // A change to a new generation; the rebuild of a rebuild leaves its state as it is.
      if (!/INSERT \{ GRAPH <[^>]*\/_~read\/state> \{[^}]*readGraphGeneration>/.test(sparql)) return fails(sparql);
      const error = first(`change${sparql.includes(READ_GRAPH_BUILD_PROGRESS_PREDICATE) ? ' with its record' : ''}`, 'update');
      changed = error === undefined;
      return error;
    };
    adapter.failQuery = (sparql) => {
      if (sparql.includes(READ_GRAPH_BUILD_PROGRESS_PREDICATE)) return first('record', 'query');
      if (sparql !== readGraphStateRowQuery(wholeVm)) return undefined;
      const readBack = changed;
      changed = false;
      return first(readBack ? 'read back' : 'row', 'query');
    };
    // It fails at its first copy, so the next build has only the record that this one carried to its row.
    await expect(buildReadGraph({ ...context, batching: { ...BATCHING, batchAttempts: 5 } }, vm)).rejects.toThrow('connection reset');
    expect(sends).toEqual([
      'row', 'write', 'row', 'record', 'write', 'row', 'record', 'change with its record', 'write',
      'row', 'record', 'change with its record', 'read back', 'write', 'row', 'record', 'change with its record', 'read back',
    ]);
    await Promise.all(writes);
    expect(notedMark()).toBe(false);
    adapter.failUpdate = adapter.failQuery = undefined;
    expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', resumed: 5, row: { state: 'ready' } });
    expect(await checkReadGraph(store, wholeVm, 'full')).toMatchObject({ outcome: 'consistent' });
  });

  for (const [what, answer] of [
    ['expired in the queue', (operation) => expired(operation)],
    ['timed out in the store, changing nothing', (operation) => timeout(operation)],
    ['timed out in the store, which made its change', (operation, landed) => (operation === 'update' ? landed().then(() => timeout(operation)) : timeout(operation))],
  ] as ReadonlyArray<readonly [string, (operation: 'query' | 'update', landed: () => Promise<void>) => Error | Promise<Error>]>) {
    it(`never starts over, whichever of its requests and the one after it ${what}`, async () => {
      let positions = 0;
      for (let reached = true; reached; positions += 1) {
        const at = positions;
        const { adapter, context, checkpointed, layer, notedMark, store, vm, wholeVm } = await interrupted();
        let failing = true;
        let requests = 0;
        const updates: string[] = [];
        const due = () => failing && (requests += 1) > at && requests <= at + 2;
        adapter.failQuery = (sparql) => (due() ? answer('query', () => land(adapter, sparql)) as Error : undefined);
        adapter.failUpdate = (sparql) => {
          updates.push(sparql);
          return due() ? answer('update', () => land(adapter, sparql)) : undefined;
        };
        await buildReadGraph(context, vm).catch((error: unknown) => expect(String(error)).toMatch(/queue wait timeout|exceeded its store deadline/));
        failing = false;
        reached = requests > at;
        expect((await buildReadGraph(context, vm)).row, `request ${at}`).toMatchObject({ state: 'ready' });
        // Neither constant graph nor any of the three listed graphs can be copied again.
        expect(checkpointed.size).toBe(5);
        expect(updates.filter(sparql => sparql.startsWith(`DELETE { GRAPH <${wholeVm}>`)
          || copiedGraphs(sparql)?.some(graph => checkpointed.has(graph))), `request ${at}`).toEqual([]);
        expect(notedMark(), `request ${at}`).toBe(false);
        expect(layer.runtime.mirror.get(wholeVm)?.state).toBe('ready');
        expect(await checkReadGraph(store, wholeVm, 'full')).toMatchObject({ outcome: 'consistent' });
      }
      // Each request of the build was one of them, down to the last.
      expect(positions).toBeGreaterThan(20);
    });
  }

  it('goes on from the start of a rebuild that landed only after the build had read its row back', async () => {
    const { adapter, context, notedMark, store, vm, wholeVm } = await interrupted();
    let late = '';
    adapter.failUpdate = (sparql) => (changeTo(sparql) === 'rebuilding' ? (late = sparql, timeout('update')) : undefined);
    expect(await failure(context, vm)).toEqual({ step: 'state transition', batch: { action: 'start-rebuild' }, request: UPDATE, ...none });
    adapter.failUpdate = undefined;
    await land(adapter, late);
    expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', resumed: 5, row: { state: 'ready' } });
    expect(notedMark()).toBe(false);
    expect(await checkReadGraph(store, wholeVm, 'full')).toMatchObject({ outcome: 'consistent' });
  });

  it('gives up on a change of its row after as many tries as a batch has and keeps its record, while a dirty mark has one', async () => {
    const { adapter, context, vm, wholeVm } = await interrupted();
    let changes = 0;
    let state = 'rebuilding';
    adapter.failUpdate = (sparql) => (changeTo(sparql) === state && (changes += 1) > 0 ? expired('update') : undefined);
    const request = { storeOperation: 'update', queuedMs: 10_001 };
    const action = 'start-rebuild';
    expect(await failure(context, vm)).toEqual({ step: 'state transition', batch: { action }, request, earlier: [{ step: 'state transition', action, request }], earlierCount: 1 });
    expect(changes).toBe(2);
    state = 'ready';
    expect(await failure(context, vm)).toEqual({ step: 'publish', request, earlier: [{ step: 'publish', request }], earlierCount: 1 });
    expect(changes).toBe(4);
    state = 'dirty';
    expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', resumed: 9, batches: 0 });
    // It had nothing left to copy, and takes the record it carried with it.
    expect(await readStoredReadGraphBuildProgress(adapter, wholeVm)).toBeUndefined();
    await expect(markReadGraphDirty(context, wholeVm)).rejects.toThrow('queue wait timeout');
    expect(changes).toBe(5);
  });

  it('asks again for the registry before and after its row is in place, for its row between its drops, and for its member graphs', async () => {
    const { adapter, context, store, vm, wholeVm } = await open(40);
    await buildReadGraph(context, vm);
    await markReadGraphDirty(context, wholeVm);
    const sends: string[] = [];
    let place = 'registry before its row';
    let probes = 0;
    adapter.failUpdate = (sparql) => {
      if (changeTo(sparql) === 'rebuilding') place = 'registry after its row';
      if (copiedGraphs(sparql) !== undefined) place = '';
      return undefined;
    };
    // Each first request of a place expires: the two reads of the registry, the read of the row between drops, the listing.
    const first = (request: string) => {
      sends.push(request);
      return sends.filter((name) => name === request).length === 1 ? expired('query') : undefined;
    };
    let emptied = false;
    adapter.failQuery = (sparql) => {
      if (sparql === readGraphHoldsTripleAsk(wholeVm)) { probes += 1; emptied = true; return undefined; }
      if (sparql === readGraphStateRowQuery(wholeVm)) return emptied && place !== '' ? first('row between drops') : undefined;
      if (place === '') return undefined;
      return first(emptied ? 'member graphs' : place);
    };
    expect(await buildReadGraph({ ...context, batching: { ...BATCHING, triplesPerDrop: 1 } }, vm)).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
    expect(probes).toBeGreaterThan(32);
    expect([...new Set(sends)]).toEqual(['registry before its row', 'registry after its row', 'row between drops', 'member graphs']);
    expect(await checkReadGraph(store, wholeVm, 'full')).toMatchObject({ outcome: 'consistent' });
  });

  for (const [what, opening] of [['its first build', open], ['a rebuild from its record', interrupted]] as const) {
    it(`ends ${what} when another process started one first, and neither copies nor publishes under that row`, async () => {
      const { adapter, context, store, vm, wholeVm } = await opening();
      const before = (await readStoredReadGraphRow(adapter, wholeVm)).row;
      const after: string[] = [];
      let others: ReadGraphStateRow | undefined;
      adapter.failUpdate = async (sparql) => {
        if (others !== undefined) { after.push(sparql); return undefined; }
        if (changeTo(sparql) === undefined) return undefined;
        // The change of this build is on its way as the other process's lands: a build at a later generation, from an empty read graph.
        others = { readGraph: wholeVm, state: before ? 'rebuilding' : 'building', generation: (before?.generation ?? 40) + 3, ruleVersion: 1, builderVersion: CURRENT_READ_GRAPH_VERSIONS.builderVersion };
        await land(adapter, `${readGraphStateCompareAndSet(before, others)};\nDROP SILENT GRAPH <${wholeVm}>`);
        return undefined;
      };
      expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'lost', row: others });
      expect(after).toEqual([]);
      expect((await readStoredReadGraphRow(adapter, wholeVm)).row).toEqual(others);
      // The next build fences out the other one, and has no record to go on from.
      const rebuilt = await buildReadGraph(context, vm);
      expect(rebuilt).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
      expect(rebuilt.resumed).toBeUndefined();
      expect(await checkReadGraph(store, wholeVm, 'full')).toMatchObject({ outcome: 'consistent' });
    });
  }

  for (const state of ['rebuilding', 'ready']) {
    it(`leaves the read graph out of service when the store went back to an earlier state while its change to ${state} waited`, async () => {
      const { adapter, context, layer, store, vm, wholeVm } = await interrupted();
      adapter.failUpdate = (sparql) => (changeTo(sparql) === state ? (noteReadGraphStoreRestored(store), expired('update')) : undefined);
      expect(await buildReadGraph({ ...context, batching: { ...BATCHING, batchAttempts: 1 } }, vm).catch(String)).toMatch(/queue wait timeout/);
      expect(layer.runtime.mirror.get(wholeVm)?.state).toBe('dirty');
      adapter.failUpdate = undefined;
      // Copies may be gone from the store that its record counts.
      const rebuilt = await buildReadGraph(context, vm);
      expect(rebuilt).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
      expect(rebuilt.resumed).toBeUndefined();
    });
  }

  for (const next of ['the same process', 'a later start-up'] as const) {
    it(`starts over in ${next} when the store went back to an earlier state as a rebuild started from its record`, async () => {
      const { adapter, context, dataDir, notedMark, store, vm, wholeVm } = await interrupted();
      // The start lands after the restore, with the record, on a store that lacks a copy the record counts.
      adapter.failUpdate = async (sparql) => {
        if (changeTo(sparql) !== 'rebuilding') return undefined;
        await land(adapter, `DELETE WHERE { GRAPH <${wholeVm}> { <urn:s:r0> ?p ?o } }`);
        noteReadGraphStoreRestored(store);
        return undefined;
      };
      expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'lost' });
      expect(notedMark()).toBe(true);
      expect(await readStoredReadGraphBuildProgress(adapter, wholeVm)).toMatchObject({ generation: (await readStoredReadGraphRow(adapter, wholeVm)).row!.generation });
      adapter.failUpdate = undefined;
      const later = next === 'the same process' ? store
        : guardReadGraphPartition(wrapReadGraphLayer(adapter, { backend: 'oxigraph', readGraphs: { workingMemoryIdentity: IDENTITY } }));
      if (later !== store) await startReadGraphs(later, { dataDir, maintains: () => true });
      const rebuilt = await buildReadGraph({ ...context, store: later }, vm);
      expect(rebuilt).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
      expect(rebuilt.resumed).toBeUndefined();
      expect(await checkReadGraph(later, wholeVm, 'full')).toMatchObject({ outcome: 'consistent' });
    });
  }

  it('leaves the record of a later rebuild alone when the store runs a start it gave up on only after that', async () => {
    const { adapter, context, fixture, store, vm, wholeVm } = await interrupted();
    let late = '';
    adapter.failUpdate = (sparql) => (changeTo(sparql) === 'rebuilding' ? (late = sparql, timeout('update')) : undefined);
    await expect(buildReadGraph(context, vm)).rejects.toThrow('store deadline');
    adapter.failUpdate = undefined;
    await markReadGraphDirty(context, wholeVm);
    // The rebuild from empty comes to the very row that start was to make, and stops at its first copy.
    adapter.failUpdate = (sparql) => (copiedGraphs(sparql)?.includes(fixture.root) ? new Error('connection reset') : undefined);
    await expect(buildReadGraph(context, vm)).rejects.toThrow('connection reset');
    const { row } = await readStoredReadGraphRow(adapter, wholeVm);
    expect(row).toMatchObject({ state: 'rebuilding' });
    expect(late).toContain(`readGraphGeneration> ${row!.generation} .`);
    const recorded = await readStoredReadGraphBuildProgress(adapter, wholeVm);
    await land(adapter, late);
    expect(await readStoredReadGraphBuildProgress(adapter, wholeVm)).toEqual(recorded);
    adapter.failUpdate = undefined;
    expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
    expect(await checkReadGraph(store, wholeVm, 'full')).toMatchObject({ outcome: 'consistent' });
  });

  it('builds over what another process published at the generation of its own start, which got no answer', async () => {
    const { adapter, context, layer, store, vm, wholeVm } = await open();
    expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done' });
    const dirty = (await markReadGraphDirty(context, wholeVm))!;
    const theirs = { ...rebuildReadGraphFrom(dirty, CURRENT_READ_GRAPH_VERSIONS), state: 'ready' } as const;
    adapter.failUpdate = (sparql) => {
      if (changeTo(sparql) !== 'rebuilding') return undefined;
      adapter.failUpdate = undefined;
      // Built from the same row, under a rule by which a member of this one is none.
      return land(adapter, `${readGraphStateCompareAndSet(dirty, theirs)};\nDELETE WHERE { GRAPH <${wholeVm}> { <urn:s:r0> ?p ?o } }`).then(() => timeout('update'));
    };
    await expect(buildReadGraph(context, vm)).rejects.toThrow('exceeded its store deadline');
    expect((await readStoredReadGraphRow(adapter, wholeVm)).row).toEqual(theirs);
    expect(layer.runtime.mirror.get(wholeVm)?.state).toBe('dirty');
    expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
    expect(await checkReadGraph(store, wholeVm, 'full')).toMatchObject({ outcome: 'consistent' });
  });

  it('ends a repair that a dirty mark came between, though neither the mark nor the read after it got an answer', async () => {
    const { adapter, context, extra, fixture, layer, vm, wholeVm } = await open();
    expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done' });
    await markReadGraphDirty(context, wholeVm);
    let marked: Promise<unknown> | undefined;
    let unanswered = false;
    adapter.failUpdate = (sparql) => {
      // The mark waits for the lock that the repair's copy holds, and gets it before the repair publishes.
      if (copiedGraphs(sparql)?.includes(extra[0]!)) marked = markReadGraphDirty(context, wholeVm).catch(String);
      unanswered = changeTo(sparql) === 'dirty';
      return unanswered ? timeout('update') : undefined;
    };
    adapter.failQuery = (sparql) => {
      if (!unanswered || sparql !== readGraphStateRowQuery(wholeVm)) return undefined;
      unanswered = false;
      return timeout('query');
    };
    const membership = readGraphMembership(vm, fixture.registry, IDENTITY);
    expect(await repairReadGraph(context, vm, { joined: [extra[0]!], leaving: [], membership })).toMatchObject({ outcome: 'lost' });
    expect(await marked).toMatch(/store deadline/);
    expect(layer.runtime.mirror.get(wholeVm)?.state).toBe('dirty');
  });

  /** A build whose publication landed, and which ended as it could not read that back. */
  async function unconfirmed() {
    const opened = await open();
    const { adapter, context, layer, vm, wholeVm } = opened;
    let published = false;
    adapter.failUpdate = (sparql) => { published ||= changeTo(sparql) === 'ready'; return undefined; };
    adapter.failQuery = (sparql) => (published && sparql === readGraphStateRowQuery(wholeVm) ? timeout('query') : undefined);
    expect(await failure(context, vm)).toEqual({ step: 'publish', request: QUERY, ...none });
    adapter.failUpdate = adapter.failQuery = undefined;
    expect(layer.runtime.mirror.get(wholeVm)?.state).toBe('building');
    return opened;
  }

  it('builds a published read graph again when a mark that the store refused came before it learned of its publication', async () => {
    const { adapter, context, store, vm, wholeVm } = await unconfirmed();
    adapter.failUpdate = (sparql) => (changeTo(sparql) === 'dirty' ? expired('update') : undefined);
    await expect(markReadGraphDirty(context, wholeVm)).rejects.toThrow('queue wait timeout');
    adapter.failUpdate = undefined;
    const rebuilt = await buildReadGraph(context, vm);
    expect(rebuilt).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
    expect(rebuilt.resumed).toBeUndefined();
    expect(await checkReadGraph(store, wholeVm, 'full')).toMatchObject({ outcome: 'consistent' });
  });

  it('is kept out of service by a later start-up when a mark that the store refused came before it learned of its publication', async () => {
    for (const refused of [false, true]) {
      const { adapter, context, layer, vm, wholeVm } = await unconfirmed();
      const dataDir = mkdtempSync(join(tmpdir(), 'read-graph-expired-'));
      dirs.push(dataDir);
      useReadGraphMarkJournal(layer.runtime, dataDir);
      const { row } = await readStoredReadGraphRow(adapter, wholeVm);
      if (refused) {
        adapter.failUpdate = (sparql) => (changeTo(sparql) === 'dirty' ? expired('update') : undefined);
        await expect(markReadGraphDirty(context, wholeVm)).rejects.toThrow('queue wait timeout');
        adapter.failUpdate = undefined;
      }
      expect(await readStoredReadGraphRow(adapter, wholeVm)).toMatchObject({ row: { state: 'ready', generation: row!.generation } });
      expect([...(readUnstoredReadGraphMarks(dataDir).get(wholeVm) ?? [])]).toEqual(refused ? [row!.generation] : []);
      const next = wrapReadGraphLayer(adapter, { backend: 'oxigraph', readGraphs: { workingMemoryIdentity: IDENTITY } });
      const later = guardReadGraphPartition(next);
      await startReadGraphs(later, { dataDir, maintains: () => true });
      expect(next.runtime.mirror.get(wholeVm)?.state, `refused: ${refused}`).toBe(refused ? 'dirty' : 'ready');
      expect(await buildReadGraph({ ...context, store: later }, vm)).toMatchObject({ outcome: refused ? 'done' : 'current', row: { state: 'ready' } });
      expect(await checkReadGraph(later, wholeVm, 'full')).toMatchObject({ outcome: 'consistent' });
    }
  });

  it('builds a read graph again that is ready at a generation other than that of its publication', async () => {
    const { adapter, context, layer, store, vm, wholeVm } = await unconfirmed();
    const published = (await readStoredReadGraphRow(adapter, wholeVm)).row!;
    const others = { ...published, generation: published.generation + 1 };
    await land(adapter, `${readGraphStateCompareAndSet(published, others)};\nINSERT DATA { GRAPH <${wholeVm}> { <urn:s:stale> <urn:p> "stale" } }`);
    const rebuilt = await buildReadGraph(context, vm);
    expect(rebuilt).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
    expect(rebuilt.resumed).toBeUndefined();
    expect(layer.runtime.mirror.get(wholeVm)).toEqual(rebuilt.row);
    expect(await checkReadGraph(store, wholeVm, 'full')).toMatchObject({ outcome: 'consistent' });
  });

  it('does not take its publication from a store that went back to an earlier state as it read its row', async () => {
    const { adapter, context, layer, vm, wholeVm } = await unconfirmed();
    let generation = 1;
    registerStoreRecoveryGeneration(adapter, () => ({ generation, ready: true }));
    // The layer's first look notes the generation the store has now.
    await context.store.query('ASK { ?s ?p ?o }');
    adapter.failQuery = (sparql) => { if (sparql === readGraphStateRowQuery(wholeVm)) generation = 2; return undefined; };
    expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'lost' });
    expect(layer.runtime.mirror.get(wholeVm)?.state).not.toBe('ready');
    adapter.failQuery = undefined;
    expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
  });

  it('is logged as ready when the builder finds that the build it warned of had finished it', async () => {
    const { adapter, store, vm, wholeVm } = await open();
    let published = false;
    adapter.failUpdate = (sparql) => { published ||= changeTo(sparql) === 'ready'; return undefined; };
    adapter.failQuery = (sparql) => (published && sparql === readGraphStateRowQuery(wholeVm) ? timeout('query') : undefined);
    const lines: string[] = [];
    let now = 0;
    const builder = new ReadGraphBuilder({
      store, wanted: () => [vm], batching: BATCHING, intervalMs: 60_000, now: () => now, log: (line) => lines.push(line), warn: (line) => lines.push(line),
    });
    builder.start();
    await builder.whenIdle();
    adapter.failQuery = undefined;
    now = 60_000;
    builder.request();
    await builder.whenIdle();
    const { lastJob, retrying } = builder.status();
    await builder.close();
    expect(lines).toEqual([expect.stringContaining(`Read graph ${wholeVm} could not be built`), `Read graph ${wholeVm} is ready: the build that failed had finished it`]);
    expect([lastJob?.outcome, retrying]).toEqual(['current', []]);
  });

  it('ends when the batch expired as often as it may be sent, and at once when the queue takes no more requests', async () => {
    const { adapter, context, extra, vm } = await open();
    let sends = 0;
    let error = expired('query');
    adapter.failQuery = (sparql) => {
      if (sparql !== counts(extra[0]!, 6)) return undefined;
      sends += 1;
      return error;
    };
    const batching = { ...BATCHING, triplesPerCopy: 6 };
    const request = { storeOperation: 'query', queuedMs: 10_001 };
    expect(await failure({ ...context, batching }, vm)).toEqual({
      step: 'copy of listed graphs', batch: { graphs: 1, send: [2, 2] }, request,
      earlier: [{ step: 'copy of listed graphs', request }], earlierCount: 1,
    });
    expect(sends).toBe(2);
    error = new StoreSchedulerBusyError('queue_full', 'background', 'storage.readGraphBuild', { storeOperation: 'query' });
    expect(await failure({ ...context, batching }, vm)).toEqual({ step: 'copy of listed graphs', batch: { graphs: 1, send: [1, 2] }, ...none });
    expect(sends).toBe(3);
  });
});

describe('the place of a failed read-graph build', () => {
  it('is described part by part, each where it is known', () => {
    const text = (failure: Partial<ReadGraphBuildFailure>) => describeReadGraphBuildFailure({ step: 'drop', ...none, ...failure });
    expect(describeReadGraphBuildFailure(undefined)).toBe('');
    expect(text({})).toBe(' (step: drop)');
    expect(text({ step: 'state transition', batch: { action: 'mark-dirty' }, request: {} })).toBe(' (step: state transition (mark-dirty))');
    expect(text({ step: 'member window', batch: { graph: 'urn:g', window: { number: 2, from: 6 } } }))
      .toBe(' (step: member window; batch: member graph urn:g, window 2 after its first 6 triple(s))');
    expect(text({ batch: { limit: 500 }, request: { queuedMs: 7 } }))
      .toBe(' (step: drop; batch: at most 500 triple(s); request: the request was not sent: it waited 7 ms in the node\'s store queue)');
    expect(text({ request: { storeOperation: 'update', ranMs: 9, queryId: 'q', cancel: { outcome: 'unanswered', ms: 5_000 } } }))
      .toBe(' (step: drop; request: the update ran 9 ms, queryId q, cancel sent, no answer within 5000 ms)');
    expect(text({ request: { queryId: 'q', cancel: { outcome: 'failed', reason: 'fetch failed (ECONNREFUSED)', ms: 2 } } }))
      .toBe(' (step: drop; request: queryId q, cancel failed after 2 ms: fetch failed (ECONNREFUSED))');
    expect(text({ request: { queryId: 'q' } })).toBe(' (step: drop; request: queryId q)');
    const earlier = [{ step: 'drop' as const }, { step: 'state transition' as const, action: 'create', request: { queryId: 'q' } }];
    expect(text({ earlier, earlierCount: 5 }))
      .toBe(' (step: drop; earlier: 5 failure(s) the job went on from, the last 2: drop, state transition (create) [queryId q])');
  });

  it('keeps where the last job an error ended was, and the last three failures it went on from', () => {
    const trace = new ReadGraphBuildTrace();
    const error = new Error('first');
    // Nothing is kept before the job is anywhere, nor for an error that is not an object.
    trace.passed(error);
    expect(trace.failed(error)).toBe(error);
    expect(readGraphBuildFailureOf(error)).toBeUndefined();
    trace.at('drop');
    expect(trace.failed('down')).toBe('down');
    expect(readGraphBuildFailureOf('down')).toBeUndefined();
    for (let i = 0; i < 5; i += 1) {
      trace.at('state transition', { action: `change ${i}` });
      trace.passed(new Error(`passed ${i}`));
    }
    trace.at('publish');
    trace.failed(error);
    expect(readGraphBuildFailureOf(error)).toEqual({
      step: 'publish',
      earlier: [2, 3, 4].map((i) => ({ step: 'state transition', action: `change ${i}` })),
      earlierCount: 5,
    });
    // A store may end two jobs with one error object: the warning that follows each names that job's place.
    const next = new ReadGraphBuildTrace();
    next.at('drop', { limit: 500 });
    next.failed(error);
    expect(readGraphBuildFailureOf(error)).toEqual({ step: 'drop', batch: { limit: 500 }, earlier: [], earlierCount: 0 });
  });
});
