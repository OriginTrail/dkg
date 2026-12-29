import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import { linesFromNquads, registerTestSyncHandler } from './_helpers/sync-responder.js';
import { keepLongTextsInFiles, openLaneStore } from './_helpers/lane-store.js';

const CG = 'texts-in-files', GRAPH = `did:dkg:context-graph:${CG}/_shared_memory`;
let store: TripleStore, close: () => Promise<unknown>;
beforeEach(async () => { ({ store, close } = await openLaneStore()); });
afterEach(async () => { await close(); });

async function pull(limit: number): Promise<string[]> {
  const peer = registerTestSyncHandler(store, {
    syncPageSize: limit,
    snapshotBudget: { maxRows: 1_000, maxBytesEstimate: 10_000_000, maxSnapshotRows: 1, maxSnapshotBytesEstimate: 10_000_000 },
  });
  const got: string[] = [];
  for (;;) {
    const some = linesFromNquads(await peer.invoke({
      contextGraphId: CG, includeSharedMemory: true, phase: 'data', offset: got.length, limit, syncSessionId: `pages of ${limit}`,
    }));
    got.push(...some);
    if (some.length < limit) return got;
  }
}
const text = (i: number, long: boolean): string => `"text ${String(i).padStart(2, '0')}${long ? ` ${'x'.repeat(100)}` : ''}"`;
const SHAPES: Record<string, (i: number) => { subject: string; object: string }> = {
  'short texts of one property': i => ({ subject: 'urn:list', object: text(i, false) }),
  'long texts of one property': i => ({ subject: 'urn:list', object: text(i, true) }),
  'short and long texts of one property': i => ({ subject: 'urn:list', object: text(i, i % 2 === 1) }),
  'a long text for each entity': i => ({ subject: `urn:entity:${10 + i}`, object: text(i, true) }),
};

describe.each([['in the store', false], ['in files', true]])('texts %s', (_, inFiles) => {
  it.each(Object.keys(SHAPES).flatMap(shape => [1, 3, 5, 8].map(limit => [shape, limit] as const)))('%s, pages of %i', async (shape, limit) => {
    if (inFiles) ({ store, close } = await keepLongTextsInFiles({ store, close }, 100));
    await store.insert(Array.from({ length: 24 }, (_unused, i) => ({ graph: GRAPH, predicate: 'urn:item', ...SHAPES[shape]!(i) })));
    const got = await pull(limit);
    expect({ rows: got.length, different: new Set(got).size }).toEqual({ rows: 24, different: 24 });
  });
});
