// SPDX-License-Identifier: Apache-2.0
import type { createGraphKnowledgeAssetScope } from '@origintrail-official/dkg-core';
import { computeFlatKCRootV10, generateGraphKnowledgeAssetMetadata } from '@origintrail-official/dkg-publisher';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import { storeConfirmedPrefix } from './durable-held-production.js';
import { knowledgeAssetVerifiedMemoryGraph, type StagedKnowledgeAssetTriple } from './staged-knowledge-asset.js';

/** Write a confirmed copy the way sync does, from what a peer that holds it serves. Returns its root. */
export async function storeKnowledgeAssetThroughSync(input: {
  store: TripleStore;
  contextGraphId: string;
  scope: ReturnType<typeof createGraphKnowledgeAssetScope>;
  triples: readonly StagedKnowledgeAssetTriple[];
  subGraphName?: string;
  privateMerkleRoot?: Uint8Array;
  privateTripleCount?: number;
}): Promise<Uint8Array> {
  const { store, contextGraphId, scope, triples, subGraphName, privateMerkleRoot, privateTripleCount = 0 } = input;
  const assertionGraph = knowledgeAssetVerifiedMemoryGraph(contextGraphId, scope, subGraphName);
  const data = triples.map((triple) => ({ ...triple, graph: assertionGraph }));
  const merkleRoot = computeFlatKCRootV10(data, privateMerkleRoot ? [privateMerkleRoot] : []);
  await storeConfirmedPrefix(store, contextGraphId, data, generateGraphKnowledgeAssetMetadata({
    ual: scope.ual, contextGraphId, subGraphName, merkleRoot, assertionGraph,
    assertionVersion: scope.assertionVersion, publicTripleCount: data.length, privateTripleCount, privateMerkleRoot,
    // What a peer says about access never reaches the store.
    accessPolicy: 'public', publisherPeerId: '12D3KooWServingPeer', timestamp: new Date(0),
  }, { status: 'tentative' }));
  return merkleRoot;
}
