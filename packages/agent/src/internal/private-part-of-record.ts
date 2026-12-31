// SPDX-License-Identifier: Apache-2.0

import { createGraphKnowledgeAssetScope } from '@origintrail-official/dkg-core';
import { computePrivateRootV10 } from '@origintrail-official/dkg-publisher';
import { GraphManager, PrivateContentStore } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import type { DKGAgent } from '../dkg-agent.js';
import type { DescribedRequest } from '../late-publish-store.js';
import { bareRoot } from './bare-root.js';

/**
 * The published copy is public only. An edited draft that was finalized since, or another update that was staged, has
 * replaced the private part of this version; the asset must not be recorded with that one.
 */
export async function assertPrivatePartIsHere(agent: DKGAgent, request: DescribedRequest): Promise<void> {
  if (!await isPrivatePartHere(agent, request)) throw new Error('this node no longer holds the private part of the published version');
}

export async function isPrivatePartHere(agent: DKGAgent, request: DescribedRequest): Promise<boolean> {
  const { contextGraphId, name, subGraphName, agentAddress } = request;
  if (name !== undefined) {
    const root = bareRoot(request.sealMerkleRoot);
    // Recorded already: a draft of the next version may have replaced it since.
    const history = await agent.assertion.history(contextGraphId, name, { agentAddress, subGraphName });
    if (bareRoot(history?.vmCurrentAssertion) === root && bareRoot(request.vmCurrentAssertion) !== root) return true;
  }
  const privateQuads = await new PrivateContentStore(agent.store, new GraphManager(agent.store))
    .getKnowledgeAssetPrivateTriples(contextGraphId, createGraphKnowledgeAssetScope(request.kaUal, request.assertionVersion!), subGraphName);
  const privateRoot = computePrivateRootV10(privateQuads);
  return privateQuads.length === (request.privateTripleCount ?? 0)
    && bareRoot(privateRoot && ethers.hexlify(privateRoot)) === bareRoot(request.privateMerkleRoot);
}
