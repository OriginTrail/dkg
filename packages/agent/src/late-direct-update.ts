// SPDX-License-Identifier: Apache-2.0

/**
 * A direct update (`agent.update`, `POST /api/update`) whose transaction is
 * mined after this node stopped waiting for it. It is kept and settled in
 * `late-publish-record.ts`, as a publish by name. Here is what differs: the
 * call names the asset by its id and brings the content along, so there is no
 * seal and no lifecycle record. The content is in shared memory, where the
 * update stages it before the transaction is signed, and the private part in
 * the asset's private graph.
 */

import type { CanonicalFinalizationReceipt } from '@origintrail-official/dkg-chain';
import { createGraphKnowledgeAssetScope, createOperationContext } from '@origintrail-official/dkg-core';
import {
  KnowledgeAssetOperationPublicSnapshotNotFoundError, resolveKnowledgeAssetOperationPublicQuads, type KnowledgeAssetVmPublishRequest,
} from '@origintrail-official/dkg-publisher';
import { GraphManager } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import type { DKGAgent } from './dkg-agent.js';
import { packKnowledgeAssetIdFromIdentity, unpackKnowledgeAssetId } from './ka-identity.js';
import { normalizeOptionalContextGraphId } from './vm-publish-workflow-helpers.js';

/** What a direct update carries, in the words of a publish by name. */
export type DirectUpdateRequest = Pick<KnowledgeAssetVmPublishRequest,
  | 'contextGraphId' | 'subGraphName' | 'shareOperationId' | 'publicTripleCount' | 'privateMerkleRoot' | 'privateTripleCount'
  | 'sealMerkleRoot' | 'accessPolicy' | 'allowedPeers'> & {
    readonly kaUal: string;
    readonly assertionVersion: string;
    readonly name?: undefined;
    readonly agentAddress?: undefined;
    readonly vmCurrentAssertion?: undefined;
    /** The access settings as the call named them, see {@link namedAccessOf}; the two fields above become what they resolve to. */
    readonly namedAccess: string;
  };

/** The access settings that a call names, for comparison: read as the publisher does, in any order, and empty for none. */
export const namedAccessOf = ({ accessPolicy, allowedPeers }: Pick<KnowledgeAssetVmPublishRequest, 'accessPolicy' | 'allowedPeers'>): string => {
  const peers = [...new Set((allowedPeers ?? []).map((peer) => peer.trim()).filter(Boolean))].sort();
  return accessPolicy === undefined && peers.length === 0 ? '' : JSON.stringify([accessPolicy ?? null, ...peers]);
};

/** The UAL under which this node holds an asset, or undefined for an id that is none. */
export function ualOfKnowledgeAssetId(chainId: string, kaId: bigint): string | undefined {
  if (kaId <= 0n || kaId >= 1n << 256n) return undefined;
  const { agentAddress, kaNumber } = unpackKnowledgeAssetId(kaId);
  return `did:dkg:${chainId}/${agentAddress}/${kaNumber}`;
}

/** Write the version that a final transaction carries, if the chain still has it as the newest one. */
export async function materializeDirectUpdate(
  agent: DKGAgent, request: DirectUpdateRequest, receipt: CanonicalFinalizationReceipt, signal?: AbortSignal,
): Promise<void> {
  const { contextGraphId, subGraphName, shareOperationId, sealMerkleRoot } = request;
  const { ual, assertionVersion, agentAddress, kaNumber } = createGraphKnowledgeAssetScope(request.kaUal, request.assertionVersion);
  const version = BigInt(assertionVersion);
  const kaId = packKnowledgeAssetIdFromIdentity({ agentAddress, kaNumber });
  const isRoot = (root: string) => root.toLowerCase() === sealMerkleRoot.toLowerCase();
  if (receipt.kaId !== kaId || receipt.assertionVersion !== version || !isRoot(ethers.hexlify(receipt.merkleRoot))) {
    throw new Error('the transaction carries other content than the update that was kept with it');
  }
  const newest = await agent['chain'].readKnowledgeAssetVersionSnapshot?.(kaId, { signal });
  if (newest?.rootCount !== version || !isRoot(newest.latestRoot)) {
    throw new Error('the chain does not name this version as the newest one');
  }
  const onChainCgId = normalizeOptionalContextGraphId(await agent.getContextGraphOnChainId(contextGraphId, { signal }));
  if (!onChainCgId) throw new Error('the on-chain id of the context graph is not known');
  const staged = await resolveKnowledgeAssetOperationPublicQuads({
    store: agent.store, graphManager: new GraphManager(agent.store), contextGraphId, shareOperationId,
    kaUal: ual, assertionVersion, subGraphName, publicSnapshotStore: agent['publicSnapshotStore'],
  }).catch((error: unknown) => {
    // Another copy of the content will do: whatever is taken has to have the root.
    if (error instanceof KnowledgeAssetOperationPublicSnapshotNotFoundError) return undefined;
    throw error;
  });
  signal?.throwIfAborted();
  const { publisherAddress, txHash, blockNumber, blockHash, txIndex } = receipt;
  // An update is sent only when the author in the UAL signed it.
  const authorAddress = ethers.getAddress(agentAddress);
  const outcome = await agent.getOrCreateFinalizationHandler().handleChainReconciledKC({
    contextGraphId, onChainCgId, ual, merkleRoot: receipt.merkleRoot, publisherAddress, kaId, batchId: kaId,
    versionBlock: blockNumber, authorAddress, subGraphName,
    trustedAssertionEvidence: {
      assertionVersion,
      ...(staged && { publicQuadsDigest: staged.publicQuadsDigest, operationSnapshot: { shareOperationId, quads: staged.quads } }),
      publicTripleCount: request.publicTripleCount!,
      ...(request.privateMerkleRoot && { privateMerkleRoot: request.privateMerkleRoot }),
      privateTripleCount: request.privateTripleCount ?? 0,
      publisherPeerId: staged?.publisherPeerId ?? agent.peerId,
      publisherAddress, transactionHash: txHash, blockNumber, blockHash, txIndex, authorAddress,
      accessPolicy: request.accessPolicy ?? 'ownerOnly',
      allowedPeers: [...(request.allowedPeers ?? [])],
      ...(subGraphName && { subGraphName }),
    },
  }, createOperationContext('publishFromSWM'));
  if (outcome !== 'promoted' && outcome !== 'already-confirmed' && outcome !== 'stale-target') {
    throw new Error(`this node could not write the published version yet (${outcome})`);
  }
}
