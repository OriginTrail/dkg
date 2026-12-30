// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BlazegraphNamespaceManager, BlazegraphStore, OxigraphStore, SharedMemoryLiteralBlobStore, blazegraphNamespaceApiUrlFromSparqlEndpoint, type TripleStore,
} from '@origintrail-official/dkg-storage';

export interface LaneStore { readonly store: TripleStore; readonly close: () => Promise<unknown> }

/** Oxigraph; in the Blazegraph lane a namespace of its own there, which `close` takes away again. */
export async function openLaneStore(): Promise<LaneStore> {
  const url = process.env['BLAZEGRAPH_TEST_URL'];
  if (process.env['DKG_REQUIRE_BLAZEGRAPH'] === '1' && !url) throw new Error('Blazegraph endpoint required');
  if (!url) {
    const store = new OxigraphStore();
    return { store, close: () => store.close() };
  }
  const manager = new BlazegraphNamespaceManager({ namespaceApiUrl: blazegraphNamespaceApiUrlFromSparqlEndpoint(url) });
  const handles = await manager.acquireMany([`lane-${randomUUID()}`]);
  const store = new BlazegraphStore(handles[0]!.sparqlUrl);
  return { store, close: () => store.close().finally(() => manager.disposeAll(handles)) };
}

/**
 * The store as a node with local storage uses it: long texts of shared memory
 * lie in files, and the store sorts by the short name that it has in their place.
 */
export async function keepLongTextsInFiles(lane: LaneStore, thresholdBytes: number): Promise<LaneStore & { readonly files: string }> {
  const files = await mkdtemp(join(tmpdir(), 'lane-texts-'));
  return {
    files,
    store: new SharedMemoryLiteralBlobStore(lane.store, { blobDir: files, thresholdBytes }),
    close: () => lane.close().finally(() => rm(files, { recursive: true, force: true })),
  };
}
