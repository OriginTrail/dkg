import { expect } from 'vitest';
import { readGraphIri, type ReadGraphKey } from '@origintrail-official/dkg-core';
import type { TripleStore } from '../../src/triple-store.js';
import type { ReadGraphStore } from '../../src/read-graph/read-graph-store.js';
import { buildReadGraph, markReadGraphDirty, readStoredReadGraphRow, type ReadGraphJobContext } from '../../src/read-graph/rebuild.js';
import { readGraphStateCompareAndSet } from '../../src/read-graph/state.js';
import { readGraphBackfillBatch, readGraphFencedDrop } from '../../src/read-graph/statements.js';

/** One dirty-mark race, including the late copy, drop and publish of its retired generation. */
export async function expectOvertakenBuild(options: {
  adapter: TripleStore;
  layer: ReadGraphStore;
  context: ReadGraphJobContext;
  key: ReadGraphKey;
  nonMemberGraph: string;
  watchUpdate(hook: ((sparql: string) => void) | undefined): void;
  /** The harness's independent membership oracle; the live harness also runs the full check. */
  expectMembers(after: string): Promise<void>;
}): Promise<void> {
  const { adapter, layer, context, key } = options;
  const readGraph = readGraphIri(key);
  let marked: Promise<unknown> | undefined;
  options.watchUpdate((sparql) => {
    if (marked || !sparql.includes('VALUES ?g')) return;
    // Production dirty marking waits behind the copy batch's lock hold.
    marked = markReadGraphDirty(context, readGraph);
  });
  const lost = await (async () => {
    try {
      const result = await buildReadGraph(context, key);
      await marked;
      return result;
    } finally { options.watchUpdate(undefined); }
  })();
  expect(lost).toMatchObject({ outcome: 'lost', row: { state: 'dirty' } });
  const overtaken = lost.row!.generation - 1;
  expect(layer.runtime.mirror.get(readGraph)).toEqual(lost.row);
  expect(await readStoredReadGraphRow(adapter, readGraph)).toMatchObject({ row: lost.row });
  const done = await buildReadGraph(context, key);
  expect(done).toMatchObject({ outcome: 'done', row: { state: 'ready', generation: lost.row!.generation + 1 } });
  await options.expectMembers('the build after the mark');
  const triples = async () => {
    const result = await adapter.query(`SELECT ?s ?p ?o WHERE { GRAPH <${readGraph}> { ?s ?p ?o } }`);
    expect(result.type).toBe('bindings');
    return result.type === 'bindings' ? result.bindings.map(b => `${b.s} ${b.p} ${b.o}`).sort() : [];
  };
  const before = await triples();
  const stale = { state: 'building' as const, generation: overtaken };
  await adapter.update!(readGraphBackfillBatch(readGraph, stale, [options.nonMemberGraph]));
  await adapter.update!(readGraphFencedDrop(readGraph, stale));
  await adapter.update!(readGraphStateCompareAndSet(
    { ...done.row!, ...stale }, { ...done.row!, state: 'ready', generation: overtaken },
  ));
  expect(await triples()).toEqual(before);
  expect(await readStoredReadGraphRow(adapter, readGraph)).toMatchObject({ row: done.row });
  expect(layer.runtime.mirror.get(readGraph)).toEqual(done.row);
  await options.expectMembers('the late operations');
}
