import {
  MemoryLayer,
  createGraphKnowledgeAssetScope,
  knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import {
  storeKnowledgeAssetOperationPublicQuads,
  storeKnowledgeAssetWorkspaceHead,
  type KnowledgeAssetVmPublishRequest,
} from '@origintrail-official/dkg-publisher';
import { GraphManager, OxigraphStore, type TripleStore } from '@origintrail-official/dkg-storage';
import { isGraphScopedKnowledgeAssetVmPublishRequest, type GraphScopedKnowledgeAssetVmPublishRequest } from '../../src/internal/knowledge-asset-vm-publish-request.js';
import { ethers } from 'ethers';

export type StagedKnowledgeAssetScope = ReturnType<typeof createGraphKnowledgeAssetScope>;

export interface StagedKnowledgeAssetTriple {
  subject: string;
  predicate: string;
  object: string;
}

/** The KA's own Shared Working Memory graph. */
export function knowledgeAssetSharedMemoryGraph(
  contextGraphId: string,
  scope: StagedKnowledgeAssetScope,
  subGraphName?: string,
): string {
  return knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.SharedWorkingMemory, scope, subGraphName);
}

/** The KA's own Verified Memory graph: where a promotion of this KA must land. */
export function knowledgeAssetVerifiedMemoryGraph(
  contextGraphId: string,
  scope: StagedKnowledgeAssetScope,
  subGraphName?: string,
): string {
  return knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.VerifiableMemory, scope, subGraphName);
}

/** What a share seals beside the public triples. */
export type StagedKnowledgeAssetSeal = Partial<Pick<
  Parameters<typeof storeKnowledgeAssetOperationPublicQuads>[0],
  'privateMerkleRoot' | 'privateTripleCount' | 'accessPolicy' | 'allowedPeers'
>>;

/**
 * Stage one KA's shared-memory copy the way a node holds it: the content in
 * the KA's own graph, the share operation's record, and the workspace head.
 * Chain registration and the scenario's values stay with the calling suite.
 */
export async function stageKnowledgeAssetInSharedMemory(input: {
  store: TripleStore;
  contextGraphId: string;
  scope: StagedKnowledgeAssetScope;
  triples: readonly StagedKnowledgeAssetTriple[];
  shareOperationId: string;
  publisherPeerId?: string;
  subGraphName?: string;
} & StagedKnowledgeAssetSeal): Promise<void> {
  const {
    store, contextGraphId, scope, triples, shareOperationId,
    publisherPeerId = '12D3KooWStagedPublisher', subGraphName, ...seal
  } = input;
  const graph = knowledgeAssetSharedMemoryGraph(contextGraphId, scope, subGraphName);
  const quads = triples.map((triple) => ({ ...triple, graph }));
  const graphManager = new GraphManager(store);
  await store.insert(quads);
  await storeKnowledgeAssetOperationPublicQuads({
    store,
    graphManager,
    contextGraphId,
    shareOperationId,
    kaUal: scope.ual,
    assertionVersion: scope.assertionVersion,
    quads,
    privateTripleCount: 0,
    ...seal,
    publisherPeerId,
    subGraphName,
  });
  await storeKnowledgeAssetWorkspaceHead({
    store,
    graphManager,
    contextGraphId,
    shareOperationId,
    kaUal: scope.ual,
    assertionVersion: scope.assertionVersion,
    subGraphName,
  });
}

/** Stage the share that a queued publish was made from: the queue starts no job without it. */
export async function stageShareOfQueuedPublish(
  store: TripleStore, request: GraphScopedKnowledgeAssetVmPublishRequest, triples: readonly StagedKnowledgeAssetTriple[],
  evidence?: { publisherPeerId: string; accessPolicy: NonNullable<StagedKnowledgeAssetSeal['accessPolicy']> },
): Promise<void> {
  const { contextGraphId, kaUal, assertionVersion, shareOperationId, subGraphName, privateMerkleRoot, privateTripleCount } = request;
  await stageKnowledgeAssetInSharedMemory({
    ...evidence, store, contextGraphId, scope: createGraphKnowledgeAssetScope(kaUal, assertionVersion), triples, shareOperationId, subGraphName,
    ...(privateMerkleRoot ? { privateMerkleRoot: ethers.getBytes(privateMerkleRoot), privateTripleCount } : {}),
  });
}

/** The same for a host whose store only answers with fixed rows: it finds that share, and answers everything else as before. */
export function answerWithShareOfQueuedPublish(
  host: { store: Pick<TripleStore, 'query'> }, request: KnowledgeAssetVmPublishRequest, triples: readonly StagedKnowledgeAssetTriple[],
): void {
  const answer = host.store.query;
  host.store.query = async (text, options) => {
    if (options?.source !== 'publisher.workspaceHead.acquire') return answer(text, options);
    if (!isGraphScopedKnowledgeAssetVmPublishRequest(request)) {
      throw new Error('The queued share fixture needs a graph-scoped publish request');
    }
    const store = new OxigraphStore();
    try {
      await stageShareOfQueuedPublish(store, request, triples);
      return await store.query(text, options);
    } finally {
      await store.close();
    }
  };
}

/** Whether a graph holds exactly this triple. */
export async function graphHoldsTriple(
  store: TripleStore,
  graph: string,
  triple: StagedKnowledgeAssetTriple,
): Promise<boolean> {
  const result = await store.query(
    `ASK { GRAPH <${graph}> { <${triple.subject}> <${triple.predicate}> ${triple.object} } }`,
  );
  return result.type === 'boolean' && result.value;
}
