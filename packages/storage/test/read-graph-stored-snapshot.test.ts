// SPDX-License-Identifier: Apache-2.0
import { expect, it, vi } from 'vitest';
import { MemoryLayer, readGraphIri, readGraphStateGraphIri, readScope } from '@origintrail-official/dkg-core';
import { OxigraphStore, type TripleStore } from '../src/index.js';
import { readStoredReadGraphSnapshot } from '../src/read-graph/stored-snapshot.js';
import { readStoredReadGraphRow } from '../src/read-graph/lifecycle.js';
import { CURRENT_READ_GRAPH_VERSIONS, readGraphStateReset } from '../src/read-graph/state.js';

it('reads the full stored witness through the supplied lane while lifecycle rows omit it and keep their stored versions', async () => {
  const store = new OxigraphStore();
  const readGraph = readGraphIri({ scope: readScope('stored-snapshot'), layer: MemoryLayer.VerifiableMemory });
  const row = { readGraph, state: 'ready' as const, generation: 5, ruleVersion: CURRENT_READ_GRAPH_VERSIONS.ruleVersion, builderVersion: 999 };
  try {
    await store.update(readGraphStateReset(row));
    const read = vi.fn((sparql: string) => store.query(sparql, { priority: 'background', source: 'snapshot-test' }));
    const snapshot = await readStoredReadGraphSnapshot(readGraph, read);
    expect(snapshot).toMatchObject({ row, damaged: false });
    expect(snapshot?.row?.memberRevision.length).toBe(1);
    expect(read).toHaveBeenCalledOnce();
    expect(await readStoredReadGraphRow(store, readGraph)).toEqual({ row, damaged: false });
    const ownGraph = readGraphStateGraphIri('stored-snapshot');
    const wrongGraph = readGraphStateGraphIri('another-context');
    await store.update(`INSERT { GRAPH <${wrongGraph}> { ?s ?p ?o } } WHERE { GRAPH <${ownGraph}> { ?s ?p ?o } }`);
    expect(await readStoredReadGraphSnapshot(readGraph, read)).toEqual({ row: undefined, damaged: true });
    expect(await readStoredReadGraphRow(store, readGraph)).toEqual({ row: undefined, damaged: true });
  } finally { await store.close(); }
});

it('lets lifecycle reject a non-bindings answer while readiness callers receive no snapshot', async () => {
  const readGraph = readGraphIri({ scope: readScope('stored-snapshot'), layer: MemoryLayer.VerifiableMemory });
  const query = async () => ({ type: 'boolean' as const, value: true });
  expect(await readStoredReadGraphSnapshot(readGraph, query)).toBeUndefined();
  await expect(readStoredReadGraphRow({ query } as unknown as TripleStore, readGraph)).rejects.toThrow('expected bindings');
});
