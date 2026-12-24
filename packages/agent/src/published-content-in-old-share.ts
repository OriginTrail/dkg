// SPDX-License-Identifier: Apache-2.0

/**
 * The content of a published Knowledge Asset that this node holds only as an
 * old share.
 *
 * A share from before shares had a record of their own names its entities, not
 * its asset, so the lookup by asset finds nothing. Its rows can still be found:
 * they lie in the shared-memory graph whose name follows from the asset's id.
 * Only that graph is looked at. The old operations of a Context Graph can be
 * many thousands and are never searched.
 */

import {
  MemoryLayer,
  assertSafeIri,
  contextGraphDataUri,
  contextGraphLayerUriCandidates,
  contextGraphMetaUri,
  createGraphKnowledgeAssetScope,
  type GraphKnowledgeAssetScope,
} from '@origintrail-official/dkg-core';
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import {
  exceedsExactGraphReadLimit,
  verifyExactGraphContent,
  type VerifiedExactGraphContent,
} from './exact-graph-content-verifier.js';

const DKG = 'http://dkg.io/ontology/';

interface AssetInNamespace {
  readonly contextGraphId: string;
  readonly ual: string;
  readonly subGraphName?: string;
}

/** The asset's own share graph, in lower case and in the checksum spelling older nodes wrote. None for a UAL without author and number. */
function shareGraphs({ contextGraphId, ual, subGraphName }: AssetInNamespace): string[] {
  let scope: ReturnType<typeof createGraphKnowledgeAssetScope>;
  try {
    scope = createGraphKnowledgeAssetScope(ual, 1);
  } catch {
    return [];
  }
  return contextGraphLayerUriCandidates(
    contextGraphId, MemoryLayer.SharedWorkingMemory, ethers.getAddress(scope.agentAddress), scope.kaNumber, subGraphName,
  );
}

/** Whether the graph's metadata describes the asset as graph-scoped or, with `orShare`, the asset has rows in shared memory. */
export async function hasGraphScopedMetadata(
  store: TripleStore, asset: AssetInNamespace, orShare = false,
): Promise<boolean> {
  const metaGraph = assertSafeIri(contextGraphMetaUri(asset.contextGraphId));
  const ual = assertSafeIri(asset.ual);
  const places = [
    ...['contentScopeVersion', 'kaUal', 'assertionGraph'].map(name => `GRAPH <${metaGraph}> { <${ual}> <${DKG}${name}> ?value }`),
    ...(orShare ? shareGraphs(asset).map(graph => `GRAPH <${assertSafeIri(graph)}> { ?s ?p ?value }`) : []),
  ];
  const result = await store.query(
    `ASK { ${places.map(place => `{ ${place} }`).join(' UNION ')} }`,
    { source: 'agent.finalization.hasGraphScopedMetadata' },
  );
  return result.type === 'boolean' && result.value;
}

/** What a published copy is written from. A public asset without private rows, as only then the public rows alone give the root. */
interface PublicMaterialization {
  readonly scope: GraphKnowledgeAssetScope;
  readonly head: { readonly publicTripleCount: number; readonly privateTripleCount: 0 };
  readonly verifiedLayer: { readonly layer: MemoryLayer.SharedWorkingMemory; readonly verification: VerifiedExactGraphContent };
}

export type PublishedContentInOldShare =
  | { readonly status: 'found'; readonly materialization: PublicMaterialization }
  | { readonly status: 'none' }
  /** The chain gave no answer: nothing is known, so ask again later. */
  | { readonly status: 'unknown' };

/**
 * The rows of the asset's share, if they give the Merkle root the chain has.
 *
 * With `inOlderLayout` the node lists the asset as published in the layout from
 * before each asset had a graph of its own. Where that data is complete there
 * is nothing to do, so only a share with a row that it lacks counts.
 */
export async function findPublishedContentInOldShare(
  store: TripleStore,
  chain: ChainAdapter | undefined,
  asset: AssetInNamespace & {
    readonly onChainCgId: string;
    readonly kaId: bigint;
    readonly merkleRoot: Uint8Array;
    readonly inOlderLayout: boolean;
  },
): Promise<PublishedContentInOldShare> {
  if (typeof chain?.getMerkleLeafCount !== 'function' || typeof chain.getMerkleRootCount !== 'function') return { status: 'none' };
  const lacking = asset.inOlderLayout
    ? [contextGraphDataUri(asset.contextGraphId), contextGraphDataUri(asset.contextGraphId, asset.onChainCgId)]
      .map(graph => `FILTER NOT EXISTS { GRAPH <${assertSafeIri(graph)}> { ?s ?p ?o } }`).join(' ')
    : '';
  for (const graphUri of shareGraphs(asset)) {
    const held = await store.query(
      `ASK { GRAPH <${assertSafeIri(graphUri)}> { ?s ?p ?o } ${lacking} }`,
      { source: 'agent.finalization.oldShare' },
    );
    if (held.type !== 'boolean' || !held.value) continue;
    // Every public row is one leaf, so the chain's count is also the limit of the read.
    const publicTripleCount = await chain.getMerkleLeafCount(asset.kaId).catch(() => undefined);
    if (publicTripleCount === undefined) return { status: 'unknown' };
    if (publicTripleCount < 1) return { status: 'none' };
    const content = await verifyExactGraphContent(store, {
      graphUri, publicTripleCount, expectedMerkleRoot: asset.merkleRoot, source: 'agent.finalization.oldShare',
    }).catch((error: unknown) => {
      if (exceedsExactGraphReadLimit(error)) return undefined;
      throw error;
    });
    if (content?.status !== 'verified') continue;
    const assertionVersion = await chain.getMerkleRootCount(asset.kaId).catch(() => undefined);
    if (assertionVersion === undefined) return { status: 'unknown' };
    return {
      status: 'found',
      materialization: {
        scope: createGraphKnowledgeAssetScope(asset.ual, assertionVersion),
        head: { publicTripleCount, privateTripleCount: 0 },
        verifiedLayer: { layer: MemoryLayer.SharedWorkingMemory, verification: content },
      },
    };
  }
  return { status: 'none' };
}
