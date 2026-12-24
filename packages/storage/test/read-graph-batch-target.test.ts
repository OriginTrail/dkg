import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { readGraphIri, type ReadGraphKey } from '@origintrail-official/dkg-core';
import { missingReadGraphMethods } from '../src/read-graph/adapter-contract.js';
import { readGraphLayerOf, wrapReadGraphLayer } from '../src/read-graph/read-graph-store.js';
import { guardReadGraphPartition } from '../src/read-graph-partition-store.js';
import { buildReadGraph, removeReadGraph, type ReadGraphBatching } from '../src/read-graph/rebuild.js';
import type { UpdateOptions } from '../src/triple-store.js';
import { copiedGraphs } from './helpers/read-graph-build-resume.js';
import { AGENT, layerFixture, q } from './helpers/read-graph-layer-conformance.js';
import { PlanningOxigraphStore } from './helpers/read-graph-planning-store.js';

/** The triples a fenced drop batch asks for, or `undefined` for any other update. */
function droppedLimit(sparql: string): number | undefined {
  if (!sparql.startsWith('DELETE { GRAPH <')) return undefined;
  const limit = /\} LIMIT (\d+) \}\n\}$/.exec(sparql)?.[1];
  return limit === undefined ? undefined : Number(limit);
}

/**
 * An adapter that offers only the methods it plans, declares a read-graph batch target, and takes at least 5 ms over
 * every copy and drop batch. It notes how many member graphs each copy batch held and how many triples each drop batch
 * asked for, and calls `afterBatch` as each of them comes in, while the job holds the read graph's lock.
 */
class TargetStore extends PlanningOxigraphStore {
  readonly copies: number[] = [];
  readonly drops: number[] = [];
  afterBatch: (() => void) | undefined;
  constructor(batchTargetMs: number) {
    super();
    for (const method of missingReadGraphMethods(this, this.readGraphCapabilities)) {
      Object.defineProperty(this, method, { value: undefined, configurable: true, writable: true });
    }
    Object.defineProperty(this, 'readGraphCapabilities', { value: { ...this.readGraphCapabilities, batchTargetMs } });
  }
  override async update(sparql: string, options?: UpdateOptions): Promise<void> {
    const graphs = copiedGraphs(sparql);
    const limit = droppedLimit(sparql);
    if (graphs !== undefined) this.copies.push(graphs.length);
    if (limit !== undefined) this.drops.push(limit);
    if (graphs !== undefined || limit !== undefined) {
      this.afterBatch?.();
      await sleep(5);
    }
    return super.update(sparql, options);
  }
}

/** Eight member graphs a copy batch at most, and no pause between batches. */
const BATCHING: Partial<ReadGraphBatching> = { pauseRatio: 0, graphsPerBatch: 8, maxGraphsPerBatch: 8 };
/** Drop batches of 2,000 triples at most, and no pause between them. */
const DROPS: Partial<ReadGraphBatching> = { pauseRatio: 0, triplesPerDrop: 2_000 };
/** Triples in the last member graph past its first: the read graph then holds 3,617. */
const BULK = 3_600;

let sequence = 0;

/**
 * A fresh context graph whose whole verifiable-memory read graph `vm` has seventeen member graphs, one triple in each
 * and `bulk` more in the last. A build copies the context graph's own graph and its sub-graph's, one a batch, and then
 * fifteen listed member graphs.
 */
async function seeded(adapter: TargetStore, bulk = 0) {
  const fixture = layerFixture(`batch-target-${sequence += 1}`);
  const store = guardReadGraphPartition(wrapReadGraphLayer(adapter, { backend: 'oxigraph' }));
  const extra = Array.from({ length: 12 }, (_, i) => `${fixture.root}/_verifiable_memory/${AGENT}/r${10 + i}`);
  const more = Array.from({ length: bulk }, (_, i) => q(`urn:bulk:${i}`, `"b${i}"`, extra.at(-1)!));
  await adapter.insert([...fixture.facts, ...[...fixture.graphs, ...extra].map((graph, i) => q(`urn:s:${i}`, `"v${i}"`, graph)), ...more]);
  const [vm] = fixture.keys as [ReadGraphKey];
  return { store, vm };
}

/** Build the read graph of a fresh context graph ({@link seeded}). */
async function build(adapter: TargetStore, batching: Partial<ReadGraphBatching>) {
  const { store, vm } = await seeded(adapter);
  return buildReadGraph({ store, batching }, vm);
}

describe('read-graph batch target', () => {
  it('sizes a job\'s batches toward the target its adapter declares', async () => {
    // Every copy batch takes longer than the declared 1 ms, so each one halves the next.
    const adapter = new TargetStore(1);
    expect((await build(adapter, BATCHING)).outcome).toBe('done');
    expect(adapter.copies).toEqual([1, 1, 8, 4, 2, 1]);
  });

  it('keeps a target the job\'s own batching names over the adapter\'s', async () => {
    const adapter = new TargetStore(1);
    expect((await build(adapter, { ...BATCHING, targetBatchMs: 1e9 })).outcome).toBe('done');
    expect(adapter.copies).toEqual([1, 1, 8, 7]);
  });

  it('keeps the adapter\'s target when the job\'s batching names its own as undefined', async () => {
    // As a caller that forwards an unset option does: the batches still halve toward the adapter's 1 ms.
    const adapter = new TargetStore(1);
    expect((await build(adapter, { ...BATCHING, targetBatchMs: undefined })).outcome).toBe('done');
    expect(adapter.copies).toEqual([1, 1, 8, 4, 2, 1]);
  });

  it('ignores an adapter target that is not a positive number', async () => {
    // The job's default of 200 ms applies: every batch takes far less, so none halves.
    for (const declared of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const adapter = new TargetStore(declared);
      expect((await build(adapter, BATCHING)).outcome).toBe('done');
      expect(adapter.copies, `declared ${declared}`).toEqual([1, 1, 8, 7]);
    }
  });

  it('sizes a removal\'s drop batches toward the target its adapter declares', async () => {
    // Every drop batch takes longer than the declared 1 ms, so each one halves the next, down to 500 triples.
    const adapter = new TargetStore(1);
    const { store, vm } = await seeded(adapter, BULK);
    expect((await buildReadGraph({ store, batching: { ...BATCHING, targetBatchMs: 1e9 } }, vm)).outcome).toBe('done');
    expect((await removeReadGraph({ store, batching: DROPS }, readGraphIri(vm))).outcome).toBe('done');
    expect(adapter.drops).toEqual([2_000, 1_000, 500, 500]);
  });

  it('sizes a batch by the time its work takes in the lock hold, not by its wait for the lock', async () => {
    // As each copy and drop batch comes in, something queues for the read graph's lock and holds it for 250 ms once the
    // batch lets it go, as foreground writes to its member graphs can: every batch after the first of its kind waits
    // longer than the 200 ms target for the lock. Their own work takes far less, so they keep their size. Drops of
    // 1,000 triples, four of them, so that a size the wait halved would show.
    const adapter = new TargetStore(200);
    const { store, vm } = await seeded(adapter, BULK);
    const readGraph = readGraphIri(vm);
    const locks = readGraphLayerOf(store)!.runtime.locks;
    adapter.afterBatch = () => void locks.withLocks([readGraph], () => sleep(250));
    expect((await buildReadGraph({ store, batching: BATCHING }, vm)).outcome).toBe('done');
    expect((await removeReadGraph({ store, batching: { ...DROPS, triplesPerDrop: 1_000 } }, readGraph)).outcome).toBe('done');
    expect(adapter.copies).toEqual([1, 1, 8, 7]);
    expect(adapter.drops).toEqual([1_000, 1_000, 1_000, 1_000]);
  }, 20_000);
});
