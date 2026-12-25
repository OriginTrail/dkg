// SPDX-License-Identifier: Apache-2.0

/** A named asset whose first version is shared, published and confirmed, on a real publisher and store. */
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION, MemoryLayer, assertionLifecycleUri, contextGraphMetaUri, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';
import { computePrivateRootV10, generateGraphKnowledgeAssetMetadata } from '../../src/index.js';
import { AGENT, CG, DKG, ENTITY_1, NAME, makePublisher, q, registerSubGraph, seedShared } from './assertion-pull.js';

export const META = contextGraphMetaUri(CG);

/** Every row of the store, to show what a call changed or that it wrote nothing. */
export async function allRows(store: TripleStore): Promise<Quad[]> {
  const result = await store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } }');
  if (result.type !== 'bindings') throw new Error('expected rows');
  return result.bindings.map(row => q(row.s!, row.p!, row.o!, row.g!))
    .sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1);
}

/** Give `subject` exactly these values of `predicate`. */
export async function setValues(store: TripleStore, subject: string, predicate: string, objects: readonly string[]): Promise<void> {
  await store.deleteByPattern({ graph: META, subject, predicate });
  await store.insert(objects.map(object => q(subject, predicate, object, META)));
}

export async function publishedAsset({ subGraphName }: { subGraphName?: string } = {}) {
  const { publisher, store } = await makePublisher();
  if (subGraphName) await registerSubGraph(store, subGraphName);
  const shared = await seedShared(publisher, store, { subGraphName, privateQuads: [q(ENTITY_1, 'urn:test:secret', '"for the owner"')] });
  const scope = createGraphKnowledgeAssetScope(shared.kaUal, shared.assertionVersion);
  const vmGraph = knowledgeAssetLayerGraphUri(CG, MemoryLayer.VerifiableMemory, scope, subGraphName);
  const lifecycle = assertionLifecycleUri(CG, AGENT, NAME, subGraphName);
  // What a confirmed publish leaves: the published copy, its record, the pointer, and no share.
  await store.insert([
    ...shared.publicQuads.map(quad => ({ ...quad, graph: vmGraph })),
    ...generateGraphKnowledgeAssetMetadata({
      ual: shared.kaUal, contextGraphId: CG, subGraphName, assertionVersion: shared.assertionVersion, assertionGraph: vmGraph,
      merkleRoot: Buffer.from(shared.merkleRoot.slice(2), 'hex'), publicTripleCount: shared.publicQuads.length,
      privateTripleCount: shared.privateQuads.length, privateMerkleRoot: computePrivateRootV10(shared.privateQuads), publisherPeerId: 'peer', accessPolicy: 'public', timestamp: new Date(0),
    }, { status: 'confirmed', confirmation: { kind: 'finalized-materialization',
      provenance: { batchId: (BigInt(AGENT) << 96n) | BigInt(scope.kaNumber), materializedVersion: { blockNumber: 1, txIndex: 0 } } } }),
  ]);
  await store.dropGraph(shared.sharedGraphUri);
  await setValues(store, lifecycle, `${DKG}state`, ['"published"']);
  await setValues(store, lifecycle, `${DKG}memoryLayer`, ['"VM"']);
  await setValues(store, lifecycle, `${DKG}vmCurrentAssertion`, [`"${shared.merkleRoot.slice(2)}"`]);
  await setValues(store, lifecycle, `${DKG}contentScopeVersion`, [`"${GRAPH_KA_CONTENT_SCOPE_VERSION}"^^<http://www.w3.org/2001/XMLSchema#integer>`]);
  await setValues(store, lifecycle, `${DKG}shareOperationId`, []);
  return { ...shared, publisher, store, vmGraph, lifecycle };
}
