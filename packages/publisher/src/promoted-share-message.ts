// SPDX-License-Identifier: Apache-2.0

import {
  encodeWorkspacePublishRequest,
  GRAPH_KA_CONTENT_SCOPE_VERSION,
  type AssertionSeal,
  type GraphKnowledgeAssetScope,
} from '@origintrail-official/dkg-core';
import type { Quad } from '@origintrail-official/dkg-storage';
import type { PromoteOperationIntent } from './promote-operation-intent.js';
import type { ShareStatementSigner } from './share-author-statement.js';
import { sharedMemoryAuthorSealFields } from './shared-memory-author-seal.js';
import { workspacePublicQuadsDigest } from './workspace-snapshot-store.js';

/** One validated draft on its way into Shared Memory. */
export interface PromotedShare {
  readonly contextGraphId: string;
  readonly subGraphName?: string;
  /** The data graph's IRI, which the message names for every triple. */
  readonly dataGraph: string;
  readonly contentScope: GraphKnowledgeAssetScope;
  readonly operationIntent: PromoteOperationIntent & { readonly publisherPeerId: string };
  readonly publicQuads: readonly Quad[];
  readonly privateMerkleRoot?: Uint8Array;
  readonly privateTripleCount: number;
  readonly assertionName: string;
  readonly seal: AssertionSeal;
}

/** The share message of a promoted draft, and the author's statement in it, if the node could sign one. */
export async function encodePromotedShare(share: PromotedShare, sign: ShareStatementSigner | undefined): Promise<{
  readonly message: Uint8Array;
  readonly authorStatement?: Uint8Array;
}> {
  const { contextGraphId, subGraphName, dataGraph, contentScope, publicQuads, privateMerkleRoot, privateTripleCount } = share;
  const { operationId, timestampMs, publisherPeerId, accessPolicy, allowedPeers } = share.operationIntent;
  const authorStatement = await sign?.({
    contextGraphId,
    subGraphName,
    kaUal: contentScope.ual,
    assertionVersion: contentScope.assertionVersion,
    // As the record of the share states it, here and at every receiver.
    publicDigest: workspacePublicQuadsDigest(publicQuads),
    publicTripleCount: publicQuads.length,
    privateMerkleRoot,
    privateTripleCount,
    timestampMs,
    publisherPeerId,
    shareOperationId: operationId,
    accessPolicy,
    allowedPeers,
  });
  const nquads = publicQuads
    .map((q) => `<${q.subject}> <${q.predicate}> ${q.object.startsWith('"') ? q.object : `<${q.object}>`} <${dataGraph}> .`)
    .join('\n');
  const message = encodeWorkspacePublishRequest({
    contextGraphId,
    nquads: new TextEncoder().encode(nquads),
    manifest: [],
    publisherPeerId,
    shareOperationId: operationId,
    timestampMs,
    operationId,
    subGraphName,
    agentAddress: contentScope.agentAddress,
    kaNumber: contentScope.kaNumber,
    contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
    kaUal: contentScope.ual,
    assertionVersion: contentScope.assertionVersion,
    publicTripleCount: publicQuads.length,
    ...(privateMerkleRoot ? { privateMerkleRoot } : {}),
    privateTripleCount,
    accessPolicy,
    allowedPeers: [...allowedPeers],
    // GH#3294 — the seal travels with the share, so a curator can publish
    // this asset as the author's.
    ...sharedMemoryAuthorSealFields(share.assertionName, share.seal),
    ...(authorStatement ? { authorStatement } : {}),
  });
  return { message, authorStatement };
}
