// SPDX-License-Identifier: Apache-2.0

import {
  DEFAULT_CG_SHARED_PROJECTION_VERIFICATION_LIMITS_V1,
  MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1,
  canonicalizeAuthorSealStoreRoundTripRowV1,
  computeCanonicalGraphScopedAuthorSealDigestV1,
  computeKaProjectionDigestV1,
  contextGraphWorkspaceGraphUri,
  decodeCanonicalGraphScopedAuthorSealRenderedRowsV1,
  deriveCanonicalGraphScopedAuthorSealPlacementV1,
  encodeCanonicalCgSharedPublicRootProjectionV1,
  type AuthorCatalogRowV1,
  type AuthorCatalogScopeV1,
  type ContextGraphIdV1,
  type CanonicalGraphScopedAuthorSealCoordinateV1,
  type Digest32V1,
  type KaIdV1,
} from '@origintrail-official/dkg-core';
import { swmKaWriteLockKey, withKeyedLocks } from '@origintrail-official/dkg-publisher';
import {
  deleteByPatternWithoutCount,
  invalidateSwmMaterializationWitness,
  quadsToNQuads,
  readExactGraph,
  readExactGraphWithDiscoveredCount,
  tryReplaceGraphAndSubjectAtomically,
  type Quad,
  type TripleStore,
} from '@origintrail-official/dkg-storage';

import { unpackKnowledgeAssetId } from '../ka-identity.js';
import { failRfc64PublicCatalogNativeV1 as fail } from
  './public-catalog-native-errors-v1.js';
import { holdsOwedSignedCopyV1 } from '../internal/signed-copy-retention.js';

const MAX_TRANSITION_JOURNAL_ENTRIES_V1 = MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1 * 2;
const MAX_TRANSITION_GRAPH_QUADS_V1 =
  DEFAULT_CG_SHARED_PROJECTION_VERIFICATION_LIMITS_V1.maxPublicTriples;
const MAX_TRANSITION_GRAPH_NQUADS_BYTES_V1 = 256 * 1024 * 1024;
const MAX_TRANSITION_SEAL_SUBJECT_ROWS_V1 = 15;

export interface Rfc64CatalogOwnedRowRemovalV1 {
  readonly kaId: KaIdV1;
  readonly kaUal: string;
  readonly swmGraph: string;
  readonly sealMetaGraph: string;
  readonly sealSubject: string;
  readonly sealCoordinate: CanonicalGraphScopedAuthorSealCoordinateV1;
  readonly projectionDigest: Digest32V1;
  readonly sealDigest: Digest32V1;
}

export interface Rfc64SemanticTransitionLocationV1 {
  readonly swmGraph: string;
  readonly sealMetaGraph: string;
  readonly sealSubject: string;
}

export interface Rfc64SemanticTransitionPreimageV1
  extends Rfc64SemanticTransitionLocationV1 {
  readonly graphQuads: readonly Readonly<Quad>[];
  readonly sealQuads: readonly Readonly<Quad>[];
}

/** A row of the new head whose content this transition wrote. */
export interface Rfc64ActivatedCatalogRowV1 {
  readonly row: Readonly<AuthorCatalogRowV1>;
  readonly projectionMetadata: { readonly kaUal: string };
}

export function planRfc64CatalogOwnedRowRemovalV1(
  scope: Readonly<Pick<AuthorCatalogScopeV1, 'networkId' | 'contextGraphId' | 'subGraphName' | 'authorAddress'>>,
  row: Readonly<Pick<AuthorCatalogRowV1, 'kaId' | 'assertionCoordinate' | 'projectionDigest' | 'sealDigest'>>,
): Readonly<Rfc64CatalogOwnedRowRemovalV1> {
  const placement = deriveCanonicalGraphScopedAuthorSealPlacementV1({
    contextGraphId: scope.contextGraphId,
    subGraphName: scope.subGraphName,
    authorAddress: scope.authorAddress,
    assertionCoordinate: row.assertionCoordinate,
  });
  const sealCoordinate = Object.freeze({
    contextGraphId: scope.contextGraphId,
    subGraphName: scope.subGraphName,
    authorAddress: scope.authorAddress,
    assertionCoordinate: row.assertionCoordinate,
  });
  const identity = unpackKnowledgeAssetId(BigInt(row.kaId));
  return Object.freeze({
    kaId: row.kaId,
    kaUal: `did:dkg:${scope.networkId}/${identity.agentAddress}/${identity.kaNumber}`,
    swmGraph: deriveRfc64PublicSwmGraphV1(scope.contextGraphId, row.kaId),
    sealMetaGraph: placement.metaGraph,
    sealSubject: placement.subject,
    sealCoordinate,
    projectionDigest: row.projectionDigest,
    sealDigest: row.sealDigest,
  });
}

export function transitionLocationFromRfc64RemovalV1(
  removal: Readonly<Rfc64CatalogOwnedRowRemovalV1>,
): Readonly<Rfc64SemanticTransitionLocationV1> {
  return Object.freeze({
    swmGraph: removal.swmGraph,
    sealMetaGraph: removal.sealMetaGraph,
    sealSubject: removal.sealSubject,
  });
}

export async function snapshotRfc64SemanticTransitionV1(
  store: TripleStore,
  locations: readonly Readonly<Rfc64SemanticTransitionLocationV1>[],
): Promise<readonly Readonly<Rfc64SemanticTransitionPreimageV1>[]> {
  if (locations.length > MAX_TRANSITION_JOURNAL_ENTRIES_V1) {
    fail(
      'catalog-native-receiver-activation',
      `semantic transition exceeds ${MAX_TRANSITION_JOURNAL_ENTRIES_V1} exact preimages`,
    );
  }
  const journal: Rfc64SemanticTransitionPreimageV1[] = [];
  try {
    for (const location of locations) {
      const graphQuads = await readExactTransitionGraphV1(store, location.swmGraph);
      const sealQuads = await readExactSealSubjectRowsV1(
        store,
        location.sealMetaGraph,
        location.sealSubject,
        'rfc64-public-catalog-transition-snapshot',
      );
      journal.push(Object.freeze({
        ...location,
        graphQuads: Object.freeze(graphQuads.map((quad) => Object.freeze({ ...quad }))),
        sealQuads,
      }));
    }
  } catch (cause) {
    fail(
      'catalog-native-receiver-activation',
      'bounded exact semantic transition snapshot failed before mutation',
      cause,
    );
  }
  return Object.freeze(journal);
}

export async function restoreRfc64SemanticTransitionV1(
  store: TripleStore,
  journal: readonly Readonly<Rfc64SemanticTransitionPreimageV1>[],
): Promise<void> {
  for (let index = journal.length - 1; index >= 0; index -= 1) {
    const preimage = journal[index];
    if (preimage === undefined) continue;
    const restored = await tryReplaceGraphAndSubjectAtomically(
      store,
      preimage.swmGraph,
      preimage.graphQuads.map((quad) => ({ ...quad })),
      preimage.sealMetaGraph,
      preimage.sealSubject,
      preimage.sealQuads.map((quad) => ({ ...quad })),
      { source: 'rfc64-public-catalog-transition-rollback' },
    );
    if (!restored) {
      throw new Error('store lacks atomic graph/subject replacement during semantic rollback');
    }
    await assertExactSemanticTransitionPreimageV1(store, preimage);
  }
}

/**
 * Take back the activation of rows whose finalized version somebody else
 * signed: the asset was transferred, and the lane's author does not speak for
 * it any more. The same goes for a row that is older than its author's own
 * finalized version. Whoever reads shared memory must not get the row's content
 * beside, or in place of, what was shared or published after it. The location
 * gets back what it held before this transition, unless that was already a
 * version from this lane (the applied rows and those of the new head); then
 * nothing stays there. Each row is released under the asset's write lock, and
 * only while the location still holds it: what arrived since then stays.
 * `touched` takes each released place, because a row that was there already may
 * not have been written, and a rollback has to bring it back all the same.
 */
export async function releaseRfc64SupersededCatalogRowsV1(
  store: TripleStore,
  writeLocks: Map<string, Promise<void>>,
  contextGraphId: ContextGraphIdV1,
  appliedRows: readonly Readonly<AuthorCatalogRowV1>[],
  activated: readonly Rfc64ActivatedCatalogRowV1[],
  journal: readonly Readonly<Rfc64SemanticTransitionPreimageV1>[],
  touched: Set<Readonly<Rfc64SemanticTransitionPreimageV1>>,
  supersededKaIds: readonly KaIdV1[],
): Promise<void> {
  const laneRows = [...appliedRows, ...activated.map(({ row }) => row)];
  for (const kaId of supersededKaIds) {
    const target = activated.find(({ row }) => row.kaId === kaId);
    const swmGraph = deriveRfc64PublicSwmGraphV1(contextGraphId, kaId);
    const preimage = journal.find((entry) => entry.swmGraph === swmGraph);
    if (target === undefined || preimage === undefined) {
      throw new Error(`superseded KA ${kaId} is not part of this semantic transition`);
    }
    const heldLaneVersion = laneRows.some((row) => row.kaId === kaId
      && graphHoldsCatalogProjectionV1(preimage.graphQuads, row.projectionDigest));
    const lock = swmKaWriteLockKey(contextGraphId, undefined, target.projectionMetadata.kaUal);
    await withKeyedLocks(writeLocks, [lock], async () => {
      const [current] = await snapshotRfc64SemanticTransitionV1(store, [preimage]);
      if (!graphHoldsCatalogProjectionV1(current?.graphQuads ?? [], target.row.projectionDigest)) return;
      touched.add(preimage);
      await restoreRfc64SemanticTransitionV1(store, [
        heldLaneVersion ? { ...preimage, graphQuads: [], sealQuads: [] } : preimage,
      ]);
      await invalidateSwmMaterializationWitness(store, swmGraph, {
        source: 'rfc64-public-catalog-superseded-row.witnessInvalidate',
      }).catch(() => {});
    });
  }
}

/**
 * Apply the end of one catalog row. A row also ends when its asset was just
 * published, and the row does not say which. So a graph that holds exactly the
 * copy this node signed a StorageACK for, and still owes, stays: only the seal,
 * which the catalog wrote, goes. The signed copy then ends as every other one
 * does: retired once the published version is in place, or expired once the
 * chain is known not to have it.
 */
export async function deactivateRfc64CatalogOwnedProjectionV1(
  store: TripleStore,
  removal: Readonly<Rfc64CatalogOwnedRowRemovalV1>,
): Promise<'removed' | 'kept-signed-copy'> {
  let keep: boolean;
  try {
    keep = await holdsOwedSignedCopyV1(
      store,
      removal.sealCoordinate.contextGraphId,
      removal.kaUal,
      () => readExactTransitionGraphV1(store, removal.swmGraph),
    );
    if (keep) {
      await deleteByPatternWithoutCount(
        store,
        { graph: removal.sealMetaGraph, subject: removal.sealSubject },
        { source: 'rfc64-public-catalog-native-deactivation' },
      );
    }
  } catch (cause) {
    fail(
      'catalog-native-receiver-activation',
      `signed copy of KA ${removal.kaId} could not be told from its catalog row`,
      cause,
    );
  }
  if (keep) return 'kept-signed-copy';
  await removeRfc64CatalogOwnedProjectionV1(store, removal);
  return 'removed';
}

/**
 * Relinquish catalog authority only while its exact semantic row still owns the location.
 * As at the end of a row, a signed copy that this node still owes stays without the seal.
 */
export async function deactivateRfc64CatalogOwnedProjectionIfStillOwnedV1(
  store: TripleStore,
  removal: Readonly<Rfc64CatalogOwnedRowRemovalV1>,
  preimage: Readonly<Rfc64SemanticTransitionPreimageV1>,
): Promise<'removed' | 'kept-signed-copy' | 'preserved-divergent'> {
  if (!semanticPreimageBelongsToCatalogRowV1(removal, preimage)) {
    return 'preserved-divergent';
  }
  return deactivateRfc64CatalogOwnedProjectionV1(store, removal);
}

async function removeRfc64CatalogOwnedProjectionV1(
  store: TripleStore,
  removal: Readonly<Rfc64CatalogOwnedRowRemovalV1>,
): Promise<void> {
  let replaced: boolean;
  try {
    replaced = await tryReplaceGraphAndSubjectAtomically(
      store,
      removal.swmGraph,
      [],
      removal.sealMetaGraph,
      removal.sealSubject,
      [],
      { source: 'rfc64-public-catalog-native-deactivation' },
    );
  } catch (cause) {
    fail(
      'catalog-native-receiver-activation',
      `atomic SWM projection and author-seal removal failed for KA ${removal.kaId}`,
      cause,
    );
  }
  if (!replaced) {
    fail(
      'catalog-native-receiver-activation',
      'store lacks atomic named-graph and author-seal replacement for catalog removal',
    );
  }
  await invalidateSwmMaterializationWitness(store, removal.swmGraph, {
    source: 'rfc64-public-catalog-native-deactivation.witnessInvalidate',
  }).catch(() => {});
  let graphExists: boolean;
  let sealRows;
  try {
    graphExists = await store.hasGraph(removal.swmGraph, {
      source: 'rfc64-public-catalog-native-removal-post-read',
    });
    sealRows = await store.query(
      `SELECT ?p ?o WHERE { GRAPH <${removal.sealMetaGraph}> { `
        + `<${removal.sealSubject}> ?p ?o } } LIMIT 1`,
      {
        source: 'rfc64-public-catalog-native-removal-post-read',
        maxResponseBytes: 4 * 1024,
      },
    );
  } catch (cause) {
    fail('catalog-native-receiver-activation', 'removed-row exact post-read failed', cause);
  }
  if (graphExists || sealRows.type !== 'bindings' || sealRows.bindings.length !== 0) {
    fail(
      'catalog-native-receiver-activation',
      `removed KA ${removal.kaId} projection or author seal remains present`,
    );
  }
}

function graphHoldsCatalogProjectionV1(
  graphQuads: readonly Readonly<Quad>[],
  projectionDigest: Digest32V1,
): boolean {
  if (graphQuads.length === 0) return false;
  try {
    return computeKaProjectionDigestV1(encodeCanonicalCgSharedPublicRootProjectionV1(
      graphQuads.map(({ subject, predicate, object }) => ({ subject, predicate, object })),
    )) === projectionDigest;
  } catch {
    // Content that is no canonical projection did not come from a catalog row.
    return false;
  }
}

/** Whether the store has exactly the row there: the content and the author's seal that came with it. */
export function semanticPreimageBelongsToCatalogRowV1(
  removal: Readonly<Rfc64CatalogOwnedRowRemovalV1>,
  preimage: Readonly<Rfc64SemanticTransitionPreimageV1>,
): boolean {
  return graphHoldsCatalogProjectionV1(preimage.graphQuads, removal.projectionDigest)
    && semanticPreimageHasSealOfCatalogRowV1(removal, preimage);
}

/** Whether the seal at the list's own place is the one of the row. */
export function semanticPreimageHasSealOfCatalogRowV1(
  removal: Readonly<Rfc64CatalogOwnedRowRemovalV1>,
  preimage: Readonly<Rfc64SemanticTransitionPreimageV1>,
): boolean {
  try {
    // A store may hand the time back in a shorter spelling: `…:00.120Z` as `…:00.12Z`.
    const decoded = decodeCanonicalGraphScopedAuthorSealRenderedRowsV1(
      preimage.sealQuads.map(canonicalizeAuthorSealStoreRoundTripRowV1),
      removal.sealCoordinate,
    );
    return computeCanonicalGraphScopedAuthorSealDigestV1(decoded.payload)
      === removal.sealDigest;
  } catch {
    return false;
  }
}

export function deriveRfc64PublicSwmGraphV1(
  contextGraphId: ContextGraphIdV1,
  kaId: KaIdV1,
): string {
  const identity = unpackKnowledgeAssetId(BigInt(kaId));
  return `${contextGraphWorkspaceGraphUri(contextGraphId)}`
    + `/${identity.agentAddress}/${identity.kaNumber.toString()}`;
}

async function assertExactSemanticTransitionPreimageV1(
  store: TripleStore,
  preimage: Readonly<Rfc64SemanticTransitionPreimageV1>,
): Promise<void> {
  const [graphQuads, sealQuads] = await Promise.all([
    readExactGraph(store, preimage.swmGraph, {
      profile: 'bounded-single-result',
      askSizeFirst: true,
      expectedQuadCount: preimage.graphQuads.length,
      maxQuadCount: MAX_TRANSITION_GRAPH_QUADS_V1,
      maxNQuadsBytes: MAX_TRANSITION_GRAPH_NQUADS_BYTES_V1,
      outputGraph: preimage.swmGraph,
      queryOptions: { source: 'rfc64-public-catalog-transition-rollback-post-read' },
    }),
    readExactSealSubjectRowsV1(
      store,
      preimage.sealMetaGraph,
      preimage.sealSubject,
      'rfc64-public-catalog-transition-rollback-post-read',
    ),
  ]);
  if (
    canonicalQuadSetV1(graphQuads) !== canonicalQuadSetV1(preimage.graphQuads)
    || canonicalQuadSetV1(sealQuads) !== canonicalQuadSetV1(preimage.sealQuads)
  ) throw new Error('semantic transition rollback post-read differs from its exact preimage');
}

function readExactTransitionGraphV1(store: TripleStore, swmGraph: string): Promise<Quad[]> {
  return readExactGraphWithDiscoveredCount(store, swmGraph, {
    askSizeFirst: true,
    maxQuadCount: MAX_TRANSITION_GRAPH_QUADS_V1,
    maxNQuadsBytes: MAX_TRANSITION_GRAPH_NQUADS_BYTES_V1,
    outputGraph: swmGraph,
    queryOptions: { source: 'rfc64-public-catalog-transition-snapshot' },
  });
}

export async function readExactSealSubjectRowsV1(
  store: TripleStore,
  metaGraph: string,
  subject: string,
  source: string,
): Promise<readonly Readonly<Quad>[]> {
  const result = await store.query(
    `SELECT ?p ?o WHERE { GRAPH <${metaGraph}> { <${subject}> ?p ?o } } `
      + `ORDER BY ?p ?o LIMIT ${MAX_TRANSITION_SEAL_SUBJECT_ROWS_V1 + 1}`,
    { source, maxResponseBytes: 64 * 1024 },
  );
  if (result.type !== 'bindings' || result.bindings.length > MAX_TRANSITION_SEAL_SUBJECT_ROWS_V1) {
    throw new Error('exact transition seal subject exceeds its bounded row contract');
  }
  return Object.freeze(result.bindings.map((row) => {
    if (typeof row.p !== 'string' || typeof row.o !== 'string') {
      throw new Error('exact transition seal subject row is incomplete');
    }
    return Object.freeze({ subject, predicate: row.p, object: row.o, graph: metaGraph });
  }));
}

function canonicalQuadSetV1(quads: readonly Readonly<Quad>[]): string {
  return quadsToNQuads([...quads].sort(compareQuads));
}

function compareQuads(left: Readonly<Quad>, right: Readonly<Quad>): number {
  return left.subject.localeCompare(right.subject)
    || left.predicate.localeCompare(right.predicate)
    || left.object.localeCompare(right.object)
    || left.graph.localeCompare(right.graph);
}
