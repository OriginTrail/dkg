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
  ASSERTION_SEAL_PREDICATES, AuthorCatalogCodecError, assertSafeIri, buildCatalogAssertionScopeV1,
  isSwmMerkleExcludedQuad, parseAssertionSealQuads,
  type AssertionSeal, type GraphKnowledgeAssetScope,
} from '@origintrail-official/dkg-core';
import { GraphManager, loadSharedMemoryQuadsForScope, type TripleStore } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { skolemizeKnowledgeAssetParts } from './auto-partition.js';
import { computeFlatKCRootV10 } from './merkle.js';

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
 * the asset's shared-memory write lock.
 */
export async function newerCatalogShareVersion(
  store: TripleStore,
  asset: {
    readonly contextGraphId: string;
    readonly subGraphName?: string;
    readonly scope: Pick<GraphKnowledgeAssetScope, 'ual' | 'agentAddress' | 'kaNumber'>;
  },
  version: bigint,
): Promise<bigint | undefined> {
  const { contextGraphId, scope } = asset;
  const subGraphName = asset.subGraphName || undefined;
  const metaGraph = catalogMetaGraph(contextGraphId, subGraphName);
  if (metaGraph === undefined) return undefined;
  const found = await store.query(
    `CONSTRUCT { ?seal ?p ?o } WHERE { GRAPH <${assertSafeIri(metaGraph)}> { ?seal <${ASSERTION_SEAL_PREDICATES.KA_UAL}> <${assertSafeIri(scope.ual)}> ; ?p ?o } }`,
    { source: 'publisher.swm.newerCatalogShare' },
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
    { quadFilter: (quad) => !isSwmMerkleExcludedQuad(quad), querySource: 'publisher.swm.newerCatalogShare.content' },
  );
  if (held.length === 0) return undefined;
  const { publicQuads } = await skolemizeKnowledgeAssetParts(held, [], { allowCanonicalSkolemTerms: true });
  const current = newer.find((seal) => ethers.hexlify(seal.merkleRoot) === ethers.hexlify(
    computeFlatKCRootV10(publicQuads, seal.privateMerkleRoot ? [seal.privateMerkleRoot] : [])));
  return current === undefined ? undefined : BigInt(current.assertionVersion!);
}
