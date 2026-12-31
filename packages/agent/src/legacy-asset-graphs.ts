// SPDX-License-Identifier: Apache-2.0
import {
  contextGraphLayerUriCandidates, createGraphKnowledgeAssetScope, type MemoryLayer,
  LEGACY_TRUST_LEVEL_PREDICATE, TRUST_LEVEL_PREDICATE, WORKSPACE_OWNER_PREDICATE,
} from '@origintrail-official/dkg-core';
import { ethers } from 'ethers';

export interface AssetInNamespace {
  readonly contextGraphId: string;
  readonly ual: string;
  readonly subGraphName?: string;
}

/** A statement added by the local node is not evidence of an asset payload. */
export function publishedContentFilter(predicate: `?${string}`): string {
  return `FILTER(${predicate} NOT IN (<${TRUST_LEVEL_PREDICATE}>,
    <${LEGACY_TRUST_LEVEL_PREDICATE}>, <${WORKSPACE_OWNER_PREDICATE}>))`;
}

/** UALs without an author and number have no per-asset layer graph. */
export function legacyLayerGraphs({ contextGraphId, ual, subGraphName }: AssetInNamespace, layer: MemoryLayer.SharedWorkingMemory | MemoryLayer.VerifiableMemory): string[] {
  let scope: ReturnType<typeof createGraphKnowledgeAssetScope>;
  try {
    scope = createGraphKnowledgeAssetScope(ual, 1);
  } catch {
    return [];
  }
  return contextGraphLayerUriCandidates(
    contextGraphId, layer, ethers.getAddress(scope.agentAddress), scope.kaNumber, subGraphName,
  );
}
