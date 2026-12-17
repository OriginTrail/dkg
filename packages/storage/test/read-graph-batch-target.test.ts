import { describe, expect, it } from 'vitest';
import type { ReadGraphKey } from '@origintrail-official/dkg-core';
import { missingReadGraphMethods } from '../src/read-graph/adapter-contract.js';
import { wrapReadGraphLayer } from '../src/read-graph/read-graph-store.js';
import { guardReadGraphPartition } from '../src/read-graph-partition-store.js';
import { buildReadGraph, type ReadGraphBatching } from '../src/read-graph/rebuild.js';
import type { UpdateOptions } from '../src/triple-store.js';
import { copiedGraphs } from './helpers/read-graph-build-resume.js';
import { AGENT, layerFixture, q } from './helpers/read-graph-layer-conformance.js';
import { PlanningOxigraphStore } from './helpers/read-graph-planning-store.js';

/**
 * An adapter that offers only the methods it plans, declares a read-graph batch target, takes at least 5 ms over
 * every copy batch, and notes how many member graphs each copy batch held.
 */
class TargetStore extends PlanningOxigraphStore {
  readonly copies: number[] = [];
  constructor(batchTargetMs: number) {
    super();
    for (const method of missingReadGraphMethods(this, this.readGraphCapabilities)) {
      Object.defineProperty(this, method, { value: undefined, configurable: true, writable: true });
    }
    Object.defineProperty(this, 'readGraphCapabilities', { value: { ...this.readGraphCapabilities, batchTargetMs } });
  }
  override async update(sparql: string, options?: UpdateOptions): Promise<void> {
    const graphs = copiedGraphs(sparql);
    if (graphs !== undefined) {
      this.copies.push(graphs.length);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return super.update(sparql, options);
  }
}

/** Eight member graphs a copy batch at most, and no pause between batches. */
const BATCHING: Partial<ReadGraphBatching> = { pauseRatio: 0, graphsPerBatch: 8, maxGraphsPerBatch: 8 };

let sequence = 0;

/**
 * Build the whole verifiable-memory read graph of a fresh context graph, one triple in each member graph. The build
 * copies the context graph's own graph and its sub-graph's, one a batch, and then fifteen listed member graphs.
 */
async function build(adapter: TargetStore, batching: Partial<ReadGraphBatching>) {
  const fixture = layerFixture(`batch-target-${sequence += 1}`);
  const store = guardReadGraphPartition(wrapReadGraphLayer(adapter, { backend: 'oxigraph' }));
  const extra = Array.from({ length: 12 }, (_, i) => `${fixture.root}/_verifiable_memory/${AGENT}/r${10 + i}`);
  await adapter.insert([...fixture.facts, ...[...fixture.graphs, ...extra].map((graph, i) => q(`urn:s:${i}`, `"v${i}"`, graph))]);
  const [vm] = fixture.keys as [ReadGraphKey];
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
});
