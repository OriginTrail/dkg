// SPDX-License-Identifier: Apache-2.0

/** What a publish or an update that is recorded late still has to do, as one that is confirmed in time does. */

import { MemoryLayer, createGraphKnowledgeAssetScope, createOperationContext, knowledgeAssetLayerGraphUri } from '@origintrail-official/dkg-core';
import { replaceLocallyTrustedKnowledgeAssetControlEnvelope } from '@origintrail-official/dkg-publisher';
import { ethers } from 'ethers';
import type { DKGAgent } from '../dkg-agent.js';
import type { DirectUpdateRequest } from '../late-direct-update.js';
import type { DescribedRequest } from '../late-publish-store.js';
import { clearSharedCopyAfterConfirmedUpdate } from '../queued-publish-finalization.js';

/**
 * Take the shared copy of a recorded direct update away, as after one that is confirmed in time: otherwise the name of
 * an earlier share stays taken. A share with other content stays, also one with the number under which the update was
 * staged. Never throws: the version is recorded.
 */
export async function clearSharedCopy(agent: DKGAgent, request: DirectUpdateRequest, stagedVersion: string): Promise<void> {
  const { contextGraphId, subGraphName, kaUal, privateMerkleRoot } = request;
  const ctx = createOperationContext('update');
  try {
    const scope = createGraphKnowledgeAssetScope(kaUal, request.assertionVersion);
    const published = await agent.store.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${
      knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.VerifiableMemory, scope, subGraphName)}> { ?s ?p ?o } }`);
    if (published.type !== 'quads') throw new Error('the published content could not be read');
    await clearSharedCopyAfterConfirmedUpdate(agent, agent.publisher, agent['log'], ctx, {
      contextGraphId, subGraphName, kaUal, assertionVersion: stagedVersion, label: kaUal,
      sharedMemoryScope: { kind: 'named-lifecycle', identity: { agentAddress: scope.agentAddress, kaNumber: BigInt(scope.kaNumber) } },
      confirmed: { publicQuads: published.quads, privateMerkleRoot: privateMerkleRoot && ethers.getBytes(privateMerkleRoot) },
    });
  } catch (error) {
    agent['log'].warn(ctx, `The shared copy of ${kaUal} is still there after its late update: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Keep the access settings of the recorded version among the node's own, as a publish or an update in time does. They
 * come from the request that was kept with the transaction.
 */
export async function keepAccessSettings(agent: DKGAgent, request: DescribedRequest): Promise<void> {
  const { kaUal, assertionVersion, sealMerkleRoot, accessPolicy, allowedPeers = [] } = request;
  const isList = accessPolicy === 'allowList' && allowedPeers.length > 0;
  // A share names the policy of its context graph when nobody chose one. A first publish with a private part does not
  // take a "public" over from it, also in time.
  const isFirst = request.name !== undefined && request.vmCurrentAssertion === undefined;
  const isPublic = accessPolicy === 'public' && !(isFirst && (request.privateTripleCount ?? 0) > 0);
  await replaceLocallyTrustedKnowledgeAssetControlEnvelope(
    agent.store, kaUal, { assertionVersion: assertionVersion!, merkleRoot: ethers.getBytes(sealMerkleRoot) },
    { accessPolicy: isList || isPublic ? accessPolicy : 'ownerOnly',
      allowedPeers: isList ? [...allowedPeers] : [], publisherPeerId: agent.peerId });
}
