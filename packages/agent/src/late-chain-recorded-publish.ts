// SPDX-License-Identifier: Apache-2.0

/**
 * A publish whose transaction is mined after this node stopped waiting for it,
 * where this node has no lifecycle record that says what was sent. A curator
 * publishes the asset of a member with nothing but the member's seal and share.
 * The transaction is kept and settled in `late-publish-record.ts` as any other:
 * until its result is known, the share that it carries keeps its place. Once it
 * is confirmed, the version comes from the chain and that share, as in a
 * reconcile, and the asset is marked as after a publish in time.
 */

import type { CanonicalFinalizationReceipt } from '@origintrail-official/dkg-chain';
import { createGraphKnowledgeAssetScope, createOperationContext } from '@origintrail-official/dkg-core';
import { assertionLifecycleWriteLockKey, withKeyedLocks, type KnowledgeAssetVmPublishRequest } from '@origintrail-official/dkg-publisher';
import { ethers } from 'ethers';
import type { DKGAgent } from './dkg-agent.js';
import { packKnowledgeAssetIdFromIdentity } from './ka-identity.js';
import { stampPublishedVersion } from './named-ka-vm-lifecycle.js';
import { normalizeOptionalContextGraphId } from './vm-publish-workflow-helpers.js';

/** What such a publish carries, in the words of a publish by name. */
export type ChainRecordedRequest = Pick<KnowledgeAssetVmPublishRequest, 'contextGraphId' | 'name' | 'subGraphName' | 'sealMerkleRoot'> & {
  /** The author that the UAL names. */
  readonly agentAddress: string;
  readonly kaUal: string;
  readonly assertionVersion: string;
  readonly vmCurrentAssertion?: undefined;
  readonly isUpdate: boolean;
  readonly recordedFromChain: true;
};

export const isChainRecorded = (request: object): request is ChainRecordedRequest => 'recordedFromChain' in request;

/** Write the version of a final transaction, unless `isHeld` says that this node has it already, and mark the asset as published. */
export async function recordFromChain(
  agent: DKGAgent, request: ChainRecordedRequest, receipt: CanonicalFinalizationReceipt, isHeld: () => Promise<boolean>, signal?: AbortSignal,
): Promise<void> {
  const { contextGraphId, name, subGraphName, agentAddress, kaUal: ual, sealMerkleRoot } = request;
  const kaId = packKnowledgeAssetIdFromIdentity(createGraphKnowledgeAssetScope(ual, request.assertionVersion));
  if (receipt.kaId !== kaId || ethers.hexlify(receipt.merkleRoot) !== sealMerkleRoot.toLowerCase()) {
    throw new Error('the transaction carries other content than the publish that was kept with it');
  }
  if (!await isHeld()) {
    const onChainCgId = normalizeOptionalContextGraphId(await agent.getContextGraphOnChainId(contextGraphId, { signal }));
    if (!onChainCgId) throw new Error('the on-chain id of the context graph is not known');
    signal?.throwIfAborted();
    const outcome = await agent.getOrCreateFinalizationHandler().handleChainReconciledKC({
      contextGraphId, onChainCgId, ual, merkleRoot: receipt.merkleRoot, publisherAddress: receipt.publisherAddress, kaId, batchId: kaId,
      versionBlock: receipt.blockNumber, authorAddress: receipt.authorAddress ?? agentAddress, subGraphName,
    }, createOperationContext('publishFromSWM'));
    if (!await isHeld()) throw new Error(`this node could not write the published version yet (${outcome})`);
  }
  // The own record of an asset can name a newer draft, which stays: `settle` brings it up to date.
  if (await agent.assertion.history(contextGraphId, name, { agentAddress, subGraphName })) return;
  await withKeyedLocks(agent['writeLocks'], [assertionLifecycleWriteLockKey(contextGraphId, name, agentAddress, subGraphName)],
    () => stampPublishedVersion(agent.store, agent['publishedNamedKaVmLifecycleWriter'], {
      contextGraphId, agentAddress, name, subGraphName, publishedUal: ual, merkleRoot: ethers.hexlify(receipt.merkleRoot).slice(2),
      priorAssertion: undefined, packedKaId: kaId }));
  await agent.publisher.clearSwmShareComplete(contextGraphId, name, agentAddress, subGraphName);
}
