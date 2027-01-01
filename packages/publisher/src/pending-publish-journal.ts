import { ethers } from 'ethers';
import { GRAPH_KA_CONTENT_SCOPE_VERSION, MemoryLayer, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri } from '@origintrail-official/dkg-core';
import type { PendingPublish } from './pending-publish.js';
import type { JournalEntry } from './publish-journal.js';
import { decodePublishConfirmationBound } from './publish-confirmation-bound.js';

export function encodePendingPublishJournalEntry(p: PendingPublish, awaitingConfirmationRecovery: boolean): JournalEntry {
  return {
    ual: p.ual,
    contextGraphId: p.contextGraphId,
    expectedPublisherAddress: p.expectedPublisherAddress,
    expectedMerkleRoot: ethers.hexlify(p.expectedMerkleRoot),
    expectedStartKAId: p.expectedStartKAId.toString(),
    expectedEndKAId: p.expectedEndKAId.toString(),
    expectedChainId: p.expectedChainId,
    rootEntities: p.rootEntities,
    ...(p.graphScoped
      ? {
          contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
          assertionVersion: p.graphScoped.assertionVersion,
          subGraphName: p.graphScoped.subGraphName,
        }
      : {}),
    createdAt: p.createdAt,
    ...(p.cleanupStarted ? { cleanupStarted: true } : {}),
    ...(p.confirmationBound ? { confirmationBlockLowerBound: p.confirmationBound.blockNumber,
      confirmationBoundEvidence: p.confirmationBound.kind, confirmationTransactionHash: p.confirmationBound.txHash,
      confirmationBlockHash: p.confirmationBound.blockHash } : {}),
    ...(awaitingConfirmationRecovery ? { awaitingConfirmationRecovery: true } : {}),
  };
}

/** Decode persisted identity and graph scope; expiry/recovery remain registry policy. */
export function decodePendingPublishJournalEntry(entry: JournalEntry): PendingPublish {
  const scope = entry.contentScopeVersion === GRAPH_KA_CONTENT_SCOPE_VERSION && entry.assertionVersion
    ? createGraphKnowledgeAssetScope(entry.ual, entry.assertionVersion) : undefined;
  return {
    ual: entry.ual,
    contextGraphId: entry.contextGraphId,
    dataQuads: [],
    metadataQuads: [],
    expectedPublisherAddress: entry.expectedPublisherAddress,
    expectedMerkleRoot: ethers.getBytes(entry.expectedMerkleRoot),
    expectedStartKAId: BigInt(entry.expectedStartKAId),
    expectedEndKAId: BigInt(entry.expectedEndKAId),
    expectedChainId: entry.expectedChainId,
    rootEntities: entry.rootEntities ?? [],
    createdAt: entry.createdAt,
    ...(entry.cleanupStarted ? { cleanupStarted: true } : {}),
    restoredFromJournal: true,
    confirmationBound: decodePublishConfirmationBound(entry),
    ...(scope ? {
      graphScoped: {
        assertionVersion: scope.assertionVersion,
        vmGraph: knowledgeAssetLayerGraphUri(entry.contextGraphId, MemoryLayer.VerifiableMemory, scope, entry.subGraphName),
        swmGraph: knowledgeAssetLayerGraphUri(entry.contextGraphId, MemoryLayer.SharedWorkingMemory, scope, entry.subGraphName),
        subGraphName: entry.subGraphName,
      },
    } : {}),
  };
}
