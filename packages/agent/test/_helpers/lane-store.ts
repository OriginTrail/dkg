// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import {
  BlazegraphNamespaceManager, BlazegraphStore, OxigraphStore, blazegraphNamespaceApiUrlFromSparqlEndpoint, type TripleStore,
} from '@origintrail-official/dkg-storage';

/** Oxigraph; in the Blazegraph lane a namespace of its own there, which `close` takes away again. */
export async function openLaneStore(): Promise<{ readonly store: TripleStore; readonly close: () => Promise<unknown> }> {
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
