import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ReadGraphKey } from '@origintrail-official/dkg-core';
import { OxigraphStore } from '../src/adapters/oxigraph.js';
import { guardReadGraphPartition } from '../src/read-graph-partition-store.js';
import { readGraphCapabilitiesOf, streamingAdapterOf, type ReadGraphStreamingAdapter } from '../src/read-graph/adapter-contract.js';
import { READ_GRAPH_BUILD_PROGRESS_PREDICATE } from '../src/read-graph/build-progress.js';
import {
  ReadGraphBuildTrace, describeReadGraphBuildFailure, readGraphBuildFailureOf, type ReadGraphBuildFailure,
} from '../src/read-graph/build-trace.js';
import { ReadGraphBuilder } from '../src/read-graph/builder.js';
import { checkReadGraph } from '../src/read-graph/check.js';
import { useReadGraphMarkJournal } from '../src/read-graph/mark-journal.js';
import { listReadGraphMemberGraphs } from '../src/read-graph/member-listing.js';
import { readGraphMembership } from '../src/read-graph/membership.js';
import { wrapReadGraphLayer } from '../src/read-graph/read-graph-store.js';
import { buildReadGraph, markReadGraphDirty, type ReadGraphBatching, type ReadGraphJobContext } from '../src/read-graph/rebuild.js';
import { READ_GRAPH_STATE_PREDICATES, readGraphStateRowQuery } from '../src/read-graph/state.js';
import {
  readGraphHeldTripleCount, readGraphHoldsTripleAsk, readGraphMemberStreamQuery, readGraphMemberTriplesWithin,
} from '../src/read-graph/statements.js';
import { startReadGraphs } from '../src/read-graph/startup.js';
import { StoreOperationTimeoutError } from '../src/store-operation-timeout.js';
import { StorePriorityScheduler, StoreSchedulerBusyError } from '../src/store-priority-scheduler.js';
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
    // Each window is copied; the count of the graph's triples the read graph holds times out, and goes again alone.
    adapter.failQuery = (sparql) => (sparql === readGraphHeldTripleCount(wholeVm, big) ? timeout('query') : undefined);
    const count = 'count after the last window';
    expect(await failure({ ...context, batching: { ...BATCHING, triplesPerCopy: 6 } }, vm)).toEqual({
      step: 'member window', batch: { action: count, graph: big, send: [2, 2] }, request: QUERY,
      earlier: [{ step: 'member window', action: count, request: QUERY }], earlierCount: 1,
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
    const breaking: ReadGraphStreamingAdapter = {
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
      const breaking: ReadGraphStreamingAdapter = {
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

  it('lets the foreground work that waits on the store go first', async () => {
    const { adapter, context, extra, store, vm } = await open();
    // As the copy of `/r11` expires, three looks at the store's queue find foreground work in it.
    let queued = 0;
    const waiting: number[] = [];
    const idle = { ackInflight: 0, normalInflight: 0, backgroundInflight: 0, ackQueued: 0, backgroundQueued: 0, maxConcurrent: 4, ackReservedSlots: 0 };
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

  /** The state that a change of the row writes; `undefined` for any other update. */
  const changeTo = (sparql: string) => /INSERT \{ GRAPH <[^>]*\/_~read\/state> \{[^}]*readGraphState> "([a-z]+)"/.exec(sparql)?.[1];
  /** Fails the first two sends of each request it is asked about by name. */
  const twice = () => {
    const sends = new Map<string, number>();
    const fails = (request: string, operation: 'query' | 'update') => {
      const sent = (sends.get(request) ?? 0) + 1;
      sends.set(request, sent);
      return sent < 3 ? expired(operation) : undefined;
    };
    return { sends, fails };
  };

  it('publishes its row after the change, and then the read that confirms it, expired', async () => {
    const { adapter, context, extra, store, vm, wholeVm } = await open();
    const { sends, fails } = twice();
    let copies = 0;
    adapter.failUpdate = (sparql) => {
      if (copiedGraphs(sparql)?.includes(extra[1]!)) copies += 1;
      return changeTo(sparql) === 'ready' ? fails('change', 'update') : undefined;
    };
    adapter.failQuery = (sparql) => (sends.get('change') === 3 && sparql === readGraphStateRowQuery(wholeVm) ? fails('read', 'query') : undefined);
    expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
    expect([...sends]).toEqual([['change', 3], ['read', 3]]);
    expect(copies).toBe(1);
    expect(await checkReadGraph(store, wholeVm, 'full')).toMatchObject({ outcome: 'consistent' });
  });

  it('goes on from its record after every request that moves it to a new row expired', async () => {
    const { adapter, context, extra, store, vm, wholeVm } = await open();
    const reset = (sparql: string) => (copiedGraphs(sparql)?.includes(extra[1]!) ? new Error('connection reset') : undefined);
    adapter.failUpdate = reset;
    await expect(buildReadGraph(context, vm)).rejects.toThrow('connection reset');
    const { sends, fails } = twice();
    let changed = '';
    adapter.failUpdate = (sparql) => {
      const state = changeTo(sparql);
      if (state !== undefined) return fails(changed = state, 'update');
      return sparql.includes(READ_GRAPH_BUILD_PROGRESS_PREDICATE) ? fails('record', 'update') : reset(sparql);
    };
    adapter.failQuery = (sparql) => (sends.get(changed) === 3 && sparql === readGraphStateRowQuery(wholeVm) ? fails(`read of ${changed}`, 'query') : undefined);
    // It fails at its first copy, so the next build has only the record that this one carried to its row.
    await expect(buildReadGraph(context, vm)).rejects.toThrow('connection reset');
    expect([...sends]).toEqual([['dirty', 3], ['read of dirty', 3], ['rebuilding', 3], ['read of rebuilding', 3], ['record', 3]]);
    adapter.failUpdate = adapter.failQuery = undefined;
    expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', resumed: 5, row: { state: 'ready' } });
    expect(await checkReadGraph(store, wholeVm, 'full')).toMatchObject({ outcome: 'consistent' });
  });

  it('gives up on a change of its row after three sends and keeps its record, while a dirty mark sends its change once', async () => {
    const { adapter, context, vm, wholeVm } = await open();
    let changes = 0;
    adapter.failUpdate = (sparql) => {
      if (!['ready', 'dirty'].includes(changeTo(sparql) ?? '')) return undefined;
      changes += 1;
      return expired('update');
    };
    const request = { storeOperation: 'update', queuedMs: 10_001 };
    expect(await failure(context, vm)).toEqual({ step: 'publish', request, earlier: [{ step: 'publish', request }, { step: 'publish', request }], earlierCount: 2 });
    expect(changes).toBe(3);
    adapter.failUpdate = undefined;
    expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', resumed: 9 });
    changes = 0;
    adapter.failUpdate = (sparql) => (changeTo(sparql) === 'dirty' && (changes += 1) > 0 ? expired('update') : undefined);
    await expect(markReadGraphDirty(context, wholeVm)).rejects.toThrow('queue wait timeout');
    expect(changes).toBe(1);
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
