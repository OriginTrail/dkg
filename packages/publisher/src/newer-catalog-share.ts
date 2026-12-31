// SPDX-License-Identifier: Apache-2.0

/**
 * A newer share of an asset that the cleanup after a publication has to leave.
 *
 * Without a head: a version that the signed catalog brought. The catalog receiver replaces an
 * asset's shared graph together with the author's seal in the graph's catalog metadata, and writes
 * no shared-memory head. A cleanup that asks only the head would take a version the author shared
 * while an older one was waiting for the chain for the older one, and remove it.
 *
 * With a head of the published version: a share that was made while the publication waited for the
 * chain. Only a confirmed version counts the number up, so it has the number of the publication.
 */

import {
  ASSERTION_SEAL_PREDICATES, AuthorCatalogCodecError, MemoryLayer, assertSafeIri, buildCatalogAssertionScopeV1,
  createGraphKnowledgeAssetScope, isSwmMerkleExcludedQuad, knowledgeAssetLayerGraphUri, parseAssertionSealQuads,
  type AssertionSeal, type GraphKnowledgeAssetScope,
} from '@origintrail-official/dkg-core';
import {
  GraphManager, PrivateContentStore, loadSharedMemoryQuadsForScope, type Quad, type StoreWorkPriority, type TripleStore,
} from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { skolemizeKnowledgeAssetParts } from './auto-partition.js';
import { swmKaWriteLockKey, withKeyedLocks } from './keyed-lock.js';
import { computeFlatKCRootV10, computePrivateRootV10, computePublicRootV10 } from './merkle.js';
import { workspaceKnowledgeAssetHeadSubject } from './workspace-metadata-subjects.js';
import { tryResolveKnowledgeAssetWorkspaceHead, type KnowledgeAssetWorkspaceHead } from './workspace-resolution.js';
import { workspacePublicQuadsDigest } from './workspace-snapshot-store.js';

interface SharedAsset {
  readonly contextGraphId: string;
  readonly subGraphName?: string;
  readonly scope: Pick<GraphKnowledgeAssetScope, 'ual' | 'agentAddress' | 'kaNumber'>;
}

/** The public content that the asset's shared graph holds now. */
const heldPublicQuads = (store: TripleStore, { contextGraphId, subGraphName, scope }: SharedAsset, priority?: StoreWorkPriority) =>
  loadSharedMemoryQuadsForScope(
    store,
    new GraphManager(store).sharedMemoryUri(contextGraphId, subGraphName || undefined),
    'all',
    { kind: 'named-lifecycle', identity: { agentAddress: scope.agentAddress, kaNumber: BigInt(scope.kaNumber) } },
    { quadFilter: (quad) => !isSwmMerkleExcludedQuad(quad), querySource: 'publisher.swm.newerCatalogShare.content', queryOptions: { priority } },
  );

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
  asset: SharedAsset,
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

  const held = await heldPublicQuads(store, asset, priority);
  if (held.length === 0) return undefined;
  const { publicQuads } = await skolemizeKnowledgeAssetParts(held, [], { allowCanonicalSkolemTerms: true });
  const current = newer.find((seal) => ethers.hexlify(seal.merkleRoot) === ethers.hexlify(
    computeFlatKCRootV10(publicQuads, seal.privateMerkleRoot ? [seal.privateMerkleRoot] : [])));
  return current === undefined ? undefined : BigInt(current.assertionVersion!);
}

/** What a publication or an update has confirmed, as it was taken from shared memory. */
export interface ConfirmedShareContentV1 {
  readonly publicQuads: readonly Quad[];
  readonly privateMerkleRoot?: Uint8Array;
}

/**
 * Whether the head of the confirmed version belongs to a later share. Its author opens that share
 * again to give it the next number, so it counts only while it is complete: the store has one
 * private part for each version, and the publication has put its own there. The caller holds the
 * asset's shared-memory write lock.
 */
export async function isLaterShareOfVersion(
  store: TripleStore,
  asset: SharedAsset,
  head: Pick<KnowledgeAssetWorkspaceHead, 'assertionVersion' | 'publicQuadsDigest' | 'publicTripleCount' | 'privateMerkleRoot'>,
  confirmed: ConfirmedShareContentV1,
): Promise<boolean> {
  const privateRoot = head.privateMerkleRoot?.toLowerCase();
  if (privateRoot === (confirmed.privateMerkleRoot && ethers.hexlify(confirmed.privateMerkleRoot))) {
    const publicQuads = confirmed.publicQuads.filter((quad) => !isSwmMerkleExcludedQuad(quad));
    if (head.publicQuadsDigest === workspacePublicQuadsDigest(publicQuads, head.publicQuadsDigest)) return false;
    // A digest is over the terms as they were written, and a store may hold them in another form.
    // The Merkle root is the same for both.
    const held = await heldPublicQuads(store, asset);
    if (held.length === 0 && head.publicTripleCount > 0) return false;
    const [heldRoot, confirmedRoot] = [held, publicQuads].map(computePublicRootV10);
    return (heldRoot && ethers.hexlify(heldRoot)) !== (confirmedRoot && ethers.hexlify(confirmedRoot));
  }
  if (privateRoot === undefined) return true;
  const { contextGraphId, subGraphName, scope } = asset;
  const heldRoot = computePrivateRootV10(await new PrivateContentStore(store, new GraphManager(store))
    .getKnowledgeAssetPrivateTriples(contextGraphId, createGraphKnowledgeAssetScope(scope.ual, head.assertionVersion), subGraphName));
  return heldRoot !== undefined && ethers.hexlify(heldRoot) === privateRoot;
}

/**
 * Whether the asset's shared graph holds other content under the number of the published version. Its author shared
 * that while the publication waited for the chain, and opens it again to give it the next number.
 */
async function holdsOtherShareOfVersion(store: TripleStore, asset: SharedAsset, version: bigint, confirmed: ConfirmedShareContentV1): Promise<boolean> {
  const { contextGraphId, subGraphName, scope } = asset;
  const resolution = await tryResolveKnowledgeAssetWorkspaceHead({
    store, graphManager: new GraphManager(store), contextGraphId, kaUal: scope.ual, subGraphName });
  if (resolution.status === 'resolved') {
    const { head } = resolution;
    if (BigInt(head.assertionVersion) !== version) return false;
    const sameRoot = head.privateMerkleRoot?.toLowerCase() === (confirmed.privateMerkleRoot && ethers.hexlify(confirmed.privateMerkleRoot));
    // With another private part it is another share, also on a node that may not hold that part.
    return sameRoot ? isLaterShareOfVersion(store, asset, head, confirmed)
      : (await heldPublicQuads(store, asset)).length === head.publicTripleCount;
  }
  // Without a head, the author's seal in the catalog says which share the content belongs to.
  if (resolution.status === 'corrupt' || await newerCatalogShareVersion(store, asset, version - 1n) !== version) return false;
  const [held, published] = [await heldPublicQuads(store, asset), confirmed.publicQuads.filter((quad) => !isSwmMerkleExcludedQuad(quad))].map(computePublicRootV10);
  return (held && ethers.hexlify(held)) !== (published && ethers.hexlify(published));
}

/**
 * A receiving node has stored the published version `asset.scope` names: drop the asset's shared
 * graph, unless a newer version was shared in the meantime, or other content than `confirmed` with
 * the same number. A gossiped share names its version in the shared-memory head, a catalog share in
 * its seal. Returns the version that was kept. Without `confirmed` the number alone decides.
 *
 * This takes the asset's shared-memory write lock, so no share arrives between check and removal.
 * Call it without the materialization lock: other work may take the two in the other order.
 */
export async function dropPublishedShare(
  store: TripleStore,
  writeLocks: Map<string, Promise<void>>,
  asset: { readonly contextGraphId: string; readonly subGraphName?: string; readonly scope: GraphKnowledgeAssetScope },
  confirmed?: ConfirmedShareContentV1,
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
    const newer = newerHead ?? await newerCatalogShareVersion(store, asset, published)
      ?? (confirmed && await holdsOtherShareOfVersion(store, { contextGraphId, subGraphName, scope }, published, confirmed) ? published : undefined);
    if (newer === undefined) {
      await store.dropGraph(knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.SharedWorkingMemory, scope, subGraphName));
    }
    return newer;
  });
}
