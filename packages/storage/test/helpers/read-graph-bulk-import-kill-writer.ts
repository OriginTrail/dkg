// SPDX-License-Identifier: Apache-2.0
import { MemoryLayer, readGraphIri, readScope } from '@origintrail-official/dkg-core';
import { OxigraphStore } from '../../src/adapters/oxigraph.js';
import { ReadGraphStore } from '../../src/read-graph/read-graph-store.js';
import { readGraphBackendRuntime } from '../../src/read-graph/runtime.js';
import { withReadGraphSnapshotImport } from '../../src/read-graph/snapshot-import.js';
import { CURRENT_READ_GRAPH_VERSIONS, readGraphStateReset } from '../../src/read-graph/state.js';

const contextGraphId = process.env.DKG_BULK_CG!;
const raw = new OxigraphStore(process.env.DKG_BULK_PATH!);
const store = new ReadGraphStore(raw, readGraphBackendRuntime(undefined), 'oxigraph');
const readGraph = readGraphIri({ scope: readScope(contextGraphId), layer: MemoryLayer.SharedWorkingMemory });
const row = { readGraph, state: 'ready' as const, generation: 1, ...CURRENT_READ_GRAPH_VERSIONS };
await raw.update(readGraphStateReset(row));
store.runtime.mirror.set(row);
await withReadGraphSnapshotImport(store, contextGraphId, async () => {
  for (let n = 1; n <= 20; n++) {
    const graph = `did:dkg:context-graph:${contextGraphId}/_shared_memory/0x${'ab'.repeat(20)}/${n}`;
    await store.replaceGraph(graph, [{ subject: `urn:bulk:${n}`, predicate: 'urn:p', object: '"saved"', graph }]);
  }
  await raw.flush();
  process.stdout.write('bulk-durable\n');
  setInterval(() => undefined, 60_000);
  await new Promise<void>(() => {});
}, () => { throw new Error('The process should die before the import finishes'); });
