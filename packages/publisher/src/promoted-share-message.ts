// SPDX-License-Identifier: Apache-2.0

import {
  contextGraphDataUri,
  createGraphKnowledgeAssetScope,
  encodeWorkspacePublishRequest,
  GRAPH_KA_CONTENT_SCOPE_VERSION,
  type AssertionSeal,
  type GraphKnowledgeAssetScope,
  type WorkspacePublishRequestMsg,
} from '@origintrail-official/dkg-core';
import type { Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import type { PromoteOperationIntent } from './promote-operation-intent.js';
import { shareStatementAuthor, type ShareStatementSigner, type ShareStatementTerms } from './share-author-statement.js';
import { sharedMemoryAuthorSealFields } from './shared-memory-author-seal.js';
import type { SharedMemoryApplyOutcome } from './workspace-sender-key-receive.js';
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

/** The public triples of a share as its message carries them. */
function shareNQuads(quads: readonly Quad[], dataGraph: string): Uint8Array {
  return new TextEncoder().encode(quads
    .map((q) => `<${q.subject}> <${q.predicate}> ${q.object.startsWith('"') ? q.object : `<${q.object}>`} <${dataGraph}> .`)
    .join('\n'));
}

/** The share that an author's statement is about, as the message that brought it would have it, with the public triples `quads`. */
export function statedShareMessage(terms: ShareStatementTerms, authorStatement: Uint8Array, quads: readonly Quad[]): WorkspacePublishRequestMsg {
  const scope = createGraphKnowledgeAssetScope(terms.kaUal, terms.assertionVersion);
  return {
    ...terms,
    nquads: shareNQuads(quads, contextGraphDataUri(terms.contextGraphId)),
    manifest: [],
    operationId: terms.shareOperationId,
    agentAddress: scope.agentAddress,
    kaNumber: scope.kaNumber,
    contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
    assertionVersion: scope.assertionVersion,
    privateMerkleRoot: terms.privateMerkleRoot?.length ? ethers.getBytes(terms.privateMerkleRoot) : undefined,
    allowedPeers: [...terms.allowedPeers],
    authorStatement,
  };
}

/** The answer to a stated share whose author or publisher may not write in the graph, as to one that they send here. */
export function refuseStatedShare(
  terms: ShareStatementTerms, { revokedAgents, allowedPeers }: { readonly revokedAgents: ReadonlySet<string>; readonly allowedPeers: readonly string[] | null },
  logWarn: (message: string) => void,
): SharedMemoryApplyOutcome | undefined {
  let reason: string | undefined;
  if (revokedAgents.has(shareStatementAuthor(terms))) reason = 'agent envelope verification failed';
  else if (allowedPeers !== null && !allowedPeers.includes(terms.publisherPeerId)) {
    reason = `peer "${terms.publisherPeerId}" not in allowlist for context graph "${terms.contextGraphId}"`;
  }
  if (reason === undefined) return undefined;
  logWarn(`SWM write rejected: ${reason}`);
  return { applied: false, reason, retryable: false };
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
  const message = encodeWorkspacePublishRequest({
    contextGraphId,
    nquads: shareNQuads(publicQuads, dataGraph),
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
