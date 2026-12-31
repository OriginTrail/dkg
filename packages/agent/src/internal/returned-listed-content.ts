// SPDX-License-Identifier: Apache-2.0

/**
 * Content that a list has brought back. After the clean-up has removed an
 * expired share, the author's current list still names it, and a node that
 * applies the list again writes the content once more, with the author's seal
 * at the list's own place, but without a head or an operation. The clean-up
 * goes by operations, so nothing would ever remove it, and the author's row
 * would stay for good.
 *
 * It goes only if it is exactly what the row lists and has the row's seal. A
 * share from before 10.0.7 has no head either: its operation names entities, and
 * its content can be all this node has of a published asset. So content that has
 * an entity of any operation stays.
 */
import {
  ENTITY_PRED_ALT, assertCanonicalDeterministicUalV1, contextGraphSharedMemoryMetaUri, isSafeIri,
  type ContextGraphIdV1, type EvmAddressV1, type KaIdV1, type NetworkIdV1, type SwmAuthorInventoryRowV1,
} from '@origintrail-official/dkg-core';
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';

import { packKnowledgeAssetIdFromIdentity } from '../ka-identity.js';
import {
  deactivateRfc64CatalogOwnedProjectionV1, planRfc64CatalogOwnedRowRemovalV1, semanticPreimageBelongsToCatalogRowV1,
  semanticPreimageHasSealOfCatalogRowV1, snapshotRfc64SemanticTransitionV1, transitionLocationFromRfc64RemovalV1,
} from '../rfc64/catalog-semantic-authority-transition-v1.js';

const ENTITIES_PER_REQUEST = 64;

/**
 * Remove what a list has left of the row's asset, content and seal in one step.
 * Answers whether nothing of the asset is left. Call it under the asset's
 * shared-memory write lock, when nothing describes the asset any more.
 */
export async function removeReturnedListedContentV1(
  store: TripleStore, contextGraphId: ContextGraphIdV1, authorAddress: EvmAddressV1, row: Readonly<SwmAuthorInventoryRowV1>,
): Promise<boolean> {
  const { chainId, agentAddress, kaNumber } = assertCanonicalDeterministicUalV1(row.kaUal);
  return removeListedContentV1(store, { networkId: chainId as NetworkIdV1, contextGraphId, subGraphName: null, authorAddress },
    { ...row, kaId: packKnowledgeAssetIdFromIdentity({ agentAddress, kaNumber }).toString() as KaIdV1 });
}

/** The same for a row of an author's signed list. */
export async function removeListedContentV1(
  store: TripleStore, scope: Parameters<typeof planRfc64CatalogOwnedRowRemovalV1>[0], row: Parameters<typeof planRfc64CatalogOwnedRowRemovalV1>[1],
  /** Asked last, when everything else speaks for the removal. */
  mayGo: () => boolean = () => true,
): Promise<boolean> {
  const removal = planRfc64CatalogOwnedRowRemovalV1(scope, row);
  const [held] = await snapshotRfc64SemanticTransitionV1(store, [transitionLocationFromRfc64RemovalV1(removal)]);
  const { graphQuads } = held!;
  if (graphQuads.length === 0) {
    // A seal without its content would stop the first list that a node takes after it has lost its place.
    if (semanticPreimageHasSealOfCatalogRowV1(removal, held!)) await deactivateRfc64CatalogOwnedProjectionV1(store, removal);
    return true;
  }
  if (!semanticPreimageBelongsToCatalogRowV1(removal, held!)) return false;
  if (await namedByAnOperation(store, scope.contextGraphId, graphQuads)) return false;
  if (!mayGo()) return false;
  await deactivateRfc64CatalogOwnedProjectionV1(store, removal);
  // Asked instead of assumed: a copy that this node still owes to a publish may stay.
  return !await store.hasGraph(removal.swmGraph);
}

/** Whether an operation names an entity of `quads`: a subject, or the entity that a skolemized subject is a part of. */
async function namedByAnOperation(store: TripleStore, contextGraphId: string, quads: readonly Quad[]): Promise<boolean> {
  const entities = [...new Set(quads.flatMap(({ subject }) => [subject, subject.split('/.well-known/genid/')[0]!]))].filter(isSafeIri);
  for (let offset = 0; offset < entities.length; offset += ENTITIES_PER_REQUEST) {
    const values = entities.slice(offset, offset + ENTITIES_PER_REQUEST).map(entity => `<${entity}>`).join(' ');
    const result = await store.query(
      `ASK { VALUES ?entity { ${values} } GRAPH <${contextGraphSharedMemoryMetaUri(contextGraphId)}> { ?operation ${ENTITY_PRED_ALT} ?entity } }`,
      { source: 'agent.expiredInventoryRow.olderOperation' },
    );
    // Anything but a clear "no" counts as "yes".
    if (result.type !== 'boolean' || result.value) return true;
  }
  return false;
}
