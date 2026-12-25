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
  BoundedLruCache,
  LEGACY_TRUST_LEVEL_PREDICATE,
  MemoryLayer,
  TRUST_LEVEL_PREDICATE,
  WORKSPACE_OWNER_PREDICATE,
  assertSafeIri,
  contextGraphDataUri,
  contextGraphLayerUriCandidates,
  contextGraphMetaUri,
  createGraphKnowledgeAssetScope,
  knowledgeAssetLayerGraphUri,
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
  /** The chain or the store gave no answer: nothing is known, so ask again later. */
  | { readonly status: 'unknown'; readonly reason: string };

/**
 * Share graphs whose rows don't give the chain's root, with the root and the
 * row count they were compared at. A new root or another number of rows
 * (catch-up can still add some) makes comparing them again worthwhile, and so
 * does time: with an endpoint that lags behind, or rows replaced during the
 * read, a share that matches can look different once. Kept in memory, so a
 * restart compares each of them once more.
 */
export type UnmatchedOldShares = BoundedLruCache<string, { readonly compared: string; readonly at: number }>;
export const createUnmatchedOldShares = (): UnmatchedOldShares => new BoundedLruCache(5_000);
const COMPARE_AGAIN_AFTER_MS = 12 * 60 * 60 * 1_000;

/**
 * The rows of the asset's share, if they give the Merkle root the chain has.
 *
 * With `inOlderLayout` the node lists the asset as published in the layout from
 * before each asset had a graph of its own. Where that data is complete there
 * is nothing to do, so only a share with a row that it lacks counts.
 *
 * A failed read is an answer about this asset only (`unknown`), so that the
 * pass goes on with the other assets of the Context Graph.
 */
export async function findPublishedContentInOldShare(
  ...args: Parameters<typeof compareOldShares>
): Promise<PublishedContentInOldShare> {
  try {
    return await compareOldShares(...args);
  } catch (error) {
    return { status: 'unknown', reason: error instanceof Error ? error.message : String(error) };
  }
}

async function compareOldShares(
  store: TripleStore,
  chain: ChainAdapter | undefined,
  asset: AssetInNamespace & {
    readonly onChainCgId: string;
    readonly kaId: bigint;
    readonly merkleRoot: Uint8Array;
    readonly inOlderLayout: boolean;
  },
  unmatched: UnmatchedOldShares,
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
    // Counted before the read: rows that arrive during it change the count for the next visit.
    const rowCount = await store.countQuads(graphUri, { source: 'agent.finalization.oldShare.count' });
    const compared = `${ethers.hexlify(asset.merkleRoot)}:${rowCount}`;
    const before = unmatched.get(graphUri);
    if (before?.compared === compared && Date.now() - before.at < COMPARE_AGAIN_AFTER_MS) continue;
    // Every public row is one leaf, so the chain's count is also the limit of the read.
    const publicTripleCount = await chain.getMerkleLeafCount(asset.kaId);
    if (publicTripleCount < 1) return { status: 'none' };
    const content = await verifyExactGraphContent(store, {
      graphUri, publicTripleCount, expectedMerkleRoot: asset.merkleRoot, source: 'agent.finalization.oldShare',
    }).catch((error: unknown) => {
      if (exceedsExactGraphReadLimit(error)) return undefined;
      throw error;
    });
    if (content?.status !== 'verified') {
      unmatched.set(graphUri, { compared, at: Date.now() });
      continue;
    }
    const assertionVersion = await chain.getMerkleRootCount(asset.kaId);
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

/**
 * Whether the asset's share, in either spelling of its graph, has a row that the published copy lacks. Such a row can
 * be unpublished work: without a record of its own, nothing tells what a share belongs to.
 */
export async function shareSaysMoreThanPublished(store: TripleStore, asset: AssetInNamespace): Promise<boolean> {
  const published = knowledgeAssetLayerGraphUri(
    asset.contextGraphId, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(asset.ual, 1), asset.subGraphName,
  );
  for (const graph of shareGraphs(asset)) {
    const more = await store.query(
      `ASK { GRAPH <${assertSafeIri(graph)}> { ?s ?p ?o } FILTER NOT EXISTS { GRAPH <${assertSafeIri(published)}> { ?s ?p ?o } }
        FILTER(?p NOT IN (<${TRUST_LEVEL_PREDICATE}>, <${LEGACY_TRUST_LEVEL_PREDICATE}>, <${WORKSPACE_OWNER_PREDICATE}>)) }`,
      { source: 'agent.finalization.oldShare.more' },
    );
    if (more.type !== 'boolean' || more.value) return true;
  }
  return false;
}

/**
 * Take the old share away in the visit that stored the published copy from it: the pass does not come back to a
 * settled asset. `readBack` reads the stored copy again, compares it with the chain's root and only then removes the
 * share, unless that says more. If it does not get there, the asset stays unsettled and the next pass repeats it.
 */
export async function giveUpOldShare(
  ual: string, readBack: () => Promise<string | undefined>, log: (message: string) => void,
): Promise<'promoted' | 'unverified'> {
  try {
    if (await readBack() === 'already-confirmed') return 'promoted';
    log(`Chain-reconcile: kept the old share of ${ual}, as its published copy could not be read back; next pass tries again`);
  } catch (error) {
    log(`Chain-reconcile: old share of ${ual} not removed, next pass tries again: ${error instanceof Error ? error.message : String(error)}`);
  }
  return 'unverified';
}
