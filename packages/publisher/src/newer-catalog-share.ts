// SPDX-License-Identifier: Apache-2.0

/**
 * A newer version of an asset that the signed catalog brought into shared memory.
 *
 * The catalog receiver replaces an asset's shared graph together with the author's seal in the
 * graph's catalog metadata, and writes no shared-memory head. A cleanup that asks only the head
 * would take a version the author shared while an older one was waiting for the chain for the
 * older one, and remove it.
 */

import {
  ASSERTION_SEAL_PREDICATES, AuthorCatalogCodecError, MemoryLayer, assertSafeIri, buildCatalogAssertionScopeV1,
  isSwmMerkleExcludedQuad, knowledgeAssetLayerGraphUri, parseAssertionSealQuads,
  type AssertionSeal, type GraphKnowledgeAssetScope,
} from '@origintrail-official/dkg-core';
import { GraphManager, loadSharedMemoryQuadsForScope, type StoreWorkPriority, type TripleStore } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { skolemizeKnowledgeAssetParts } from './auto-partition.js';
import { swmKaWriteLockKey, withKeyedLocks } from './keyed-lock.js';
import { computeFlatKCRootV10 } from './merkle.js';
import { workspaceKnowledgeAssetHeadSubject } from './workspace-metadata-subjects.js';

/** The metadata graph in which the catalog keeps its seals, or undefined for a graph no catalog can carry. */
function catalogMetaGraph(contextGraphId: string, subGraphName: string | undefined): string | undefined {
  try {
    const lane = { contextGraphId, subGraphName: subGraphName ?? null } as Parameters<typeof buildCatalogAssertionScopeV1>[0];
    return `did:dkg:context-graph:${buildCatalogAssertionScopeV1(lane)}/_meta`;
  } catch (error) {
    if (error instanceof AuthorCatalogCodecError) return undefined;
    throw error;
  }
}

function sealOrUndefined(rows: Parameters<typeof parseAssertionSealQuads>[0], subject: string): AssertionSeal | undefined {
  try {
    return parseAssertionSealQuads(rows, subject) ?? undefined;
  } catch {
    return undefined; // A seal that cannot be read names no version.
  }
}

/**
 * The version above `version` whose catalog seal commits to exactly what the asset's shared graph
 * holds now, or undefined. The content decides, not the seal alone: a recovery may have staged the
 * published version over a newer share, and that copy is not the newer version. The caller holds
 * the asset's shared-memory write lock, and passes the priority of its other reads.
 */
export async function newerCatalogShareVersion(
  store: TripleStore,
  asset: {
    readonly contextGraphId: string;
    readonly subGraphName?: string;
    readonly scope: Pick<GraphKnowledgeAssetScope, 'ual' | 'agentAddress' | 'kaNumber'>;
  },
  version: bigint,
  priority?: StoreWorkPriority,
): Promise<bigint | undefined> {
  const { contextGraphId, scope } = asset;
  const subGraphName = asset.subGraphName || undefined;
  const metaGraph = catalogMetaGraph(contextGraphId, subGraphName);
  if (metaGraph === undefined) return undefined;
  const found = await store.query(
    `CONSTRUCT { ?seal ?p ?o } WHERE { GRAPH <${assertSafeIri(metaGraph)}> { ?seal <${ASSERTION_SEAL_PREDICATES.KA_UAL}> <${assertSafeIri(scope.ual)}> ; ?p ?o } }`,
    { source: 'publisher.swm.newerCatalogShare', priority },
  );
  const rows = found.type === 'quads' ? found.quads : [];
  const newer = [...new Set(rows.map((row) => row.subject))]
    .map((subject) => sealOrUndefined(rows, subject))
    .filter((seal): seal is AssertionSeal => seal?.assertionVersion !== undefined && BigInt(seal.assertionVersion) > version);
  if (newer.length === 0) return undefined;

  const held = await loadSharedMemoryQuadsForScope(
    store,
    new GraphManager(store).sharedMemoryUri(contextGraphId, subGraphName),
    'all',
    { kind: 'named-lifecycle', identity: { agentAddress: scope.agentAddress, kaNumber: BigInt(scope.kaNumber) } },
    { quadFilter: (quad) => !isSwmMerkleExcludedQuad(quad), querySource: 'publisher.swm.newerCatalogShare.content', queryOptions: { priority } },
  );
  if (held.length === 0) return undefined;
  const { publicQuads } = await skolemizeKnowledgeAssetParts(held, [], { allowCanonicalSkolemTerms: true });
  const current = newer.find((seal) => ethers.hexlify(seal.merkleRoot) === ethers.hexlify(
    computeFlatKCRootV10(publicQuads, seal.privateMerkleRoot ? [seal.privateMerkleRoot] : [])));
  return current === undefined ? undefined : BigInt(current.assertionVersion!);
}

/**
 * A receiving node has stored the published version `asset.scope` names: drop the asset's shared
 * graph, unless a newer version was shared in the meantime. A gossiped share names its version in
 * the shared-memory head, a catalog share in its seal. Returns the version that was kept.
 *
 * This takes the asset's shared-memory write lock, so no share arrives between check and removal.
 * Call it without the materialization lock: other work may take the two in the other order.
 */
export async function dropPublishedShare(
  store: TripleStore,
  writeLocks: Map<string, Promise<void>>,
  asset: { readonly contextGraphId: string; readonly subGraphName?: string; readonly scope: GraphKnowledgeAssetScope },
): Promise<bigint | undefined> {
  const { contextGraphId, scope } = asset;
  const subGraphName = asset.subGraphName || undefined;
  const published = BigInt(scope.assertionVersion);
  return withKeyedLocks(writeLocks, [swmKaWriteLockKey(contextGraphId, subGraphName, scope.ual)], async () => {
    const metaGraph = new GraphManager(store).sharedMemoryMetaUri(contextGraphId, subGraphName);
    const head = await store.query(
      `SELECT ?version WHERE { GRAPH <${assertSafeIri(metaGraph)}> { <${workspaceKnowledgeAssetHeadSubject(scope.ual)}> <http://dkg.io/ontology/assertionVersion> ?version } }`,
      { source: 'publisher.swm.publishedShareHead' },
    );
    const newerHead = (head.type === 'bindings' ? head.bindings : [])
      .map((row) => /^"(\d+)"/.exec(row['version'] ?? '')?.[1])
      .map((version) => (version === undefined ? 0n : BigInt(version)))
      .find((version) => version > published);
    const newer = newerHead ?? await newerCatalogShareVersion(store, asset, published);
    if (newer === undefined) {
      await store.dropGraph(knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.SharedWorkingMemory, scope, subGraphName));
    }
    return newer;
  });
}
