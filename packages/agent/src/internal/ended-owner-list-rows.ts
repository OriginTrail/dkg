// SPDX-License-Identifier: Apache-2.0
/**
 * A receiver takes the first list of a scope only if that list names everything
 * of the author that is here: a graph with content that it does not name, or a
 * seal alone, makes the receiver refuse it. Registration of a graph starts
 * a new scope. A share from before it that was published in the meantime is on
 * no list any more: its shared content has gone from here, but its seal, which
 * the list before registration brought, is still there. That seal alone would
 * keep out the new list, and with it everything that the author shares later.
 *
 * So the seals of such rows go when the new list is applied, like those of a row
 * that leaves a list. A row whose content is still here is not among them: the
 * list may come from an author that has not carried its earlier shares over yet,
 * so the receiver refuses it as before and keeps the content. That includes a
 * Core that keeps the copy it signed for: its row has ended only when that copy
 * has gone. A first list without rows takes another way and does not ask here.
 */
import {
  computeAuthorCatalogScopeDigestV1,
  type AuthorCatalogRowV1,
  type AuthorCatalogScopeV1,
  type SignedControlEnvelopeV1,
} from '@origintrail-official/dkg-core';
import type { VerifiedControlEnvelopeIssuerSignatureV1 } from '@origintrail-official/dkg-chain';
import { swmKaWriteLockKey, withKeyedLocks } from '@origintrail-official/dkg-publisher';
import { deleteByPatternWithoutCount, type TripleStore } from '@origintrail-official/dkg-storage';

import { loadExactAppliedCatalogRowsV1 } from '../rfc64/applied-catalog-authority-transition-v1.js';
import {
  planRfc64CatalogOwnedRowRemovalV1, semanticPreimageHasSealOfCatalogRowV1, snapshotRfc64SemanticTransitionV1,
  transitionLocationFromRfc64RemovalV1, type Rfc64CatalogOwnedRowRemovalV1, type Rfc64SemanticTransitionPreimageV1,
} from '../rfc64/catalog-semantic-authority-transition-v1.js';
import type { Rfc64ControlObjectOperationsV1 } from '../rfc64/control-object-store-v1.js';
import type { Rfc64InventoryV1OperationsV1 } from '../rfc64/inventory-v1/index.js';

type Row = Readonly<AuthorCatalogRowV1>;

export async function endedOwnerListRowsV1(
  receiver: Readonly<{
    store: TripleStore;
    controlObjects: Pick<Rfc64ControlObjectOperationsV1, 'getVerifiedObjectByDigest'>;
    inventory: Pick<Rfc64InventoryV1OperationsV1, 'readAppliedCatalogHeadV1'>;
  }>,
  scope: Readonly<AuthorCatalogScopeV1>,
  listed: readonly Readonly<{ row: Row }>[],
  verifyIssuerSignature: (envelope: SignedControlEnvelopeV1) => Promise<VerifiedControlEnvelopeIssuerSignatureV1>,
): Promise<readonly Row[]> {
  if (scope.governanceChainId === null || scope.subGraphName !== null) return [];
  const ownerScope = Object.freeze({
    ...scope, governanceChainId: null, governanceContractAddress: null, ownershipTransitionDigest: null, era: '0',
  }) as AuthorCatalogScopeV1;
  const applied = receiver.inventory.readAppliedCatalogHeadV1(
    computeAuthorCatalogScopeDigestV1(ownerScope), scope.authorAddress);
  if (applied === null || applied.inventoryRowCount === '0') return [];
  const head = await receiver.controlObjects.getVerifiedObjectByDigest({
    objectDigest: applied.currentCatalogHeadDigest, verifyIssuerSignature,
  });
  // Without the former list nothing is known about the seals, and the check that follows refuses them.
  if (head === null) return [];
  const rows = await loadExactAppliedCatalogRowsV1(receiver.controlObjects, head, ownerScope, verifyIssuerSignature);
  const listedIds = new Set(listed.map(({ row }) => row.kaId));
  const ended: Row[] = [];
  for (const row of rows) {
    if (listedIds.has(row.kaId)) continue;
    const { swmGraph } = planRfc64CatalogOwnedRowRemovalV1(scope, row);
    if (!await receiver.store.hasGraph(swmGraph, { source: 'rfc64-public-catalog-ended-owner-row' })) ended.push(row);
  }
  return ended;
}

/**
 * Remove what is left of an ended row: its own seal, never content. The asset
 * may have been shared again, or stored for a signature, since the look above;
 * then the seal stays as well, and so does the seal of another share of the
 * name. `kept` takes a place whose seal goes, so that a rollback puts it back and
 * leaves the content alone, too.
 */
export async function removeEndedOwnerListSealV1(
  store: TripleStore, writeLocks: Map<string, Promise<void>>, contextGraphId: string,
  removal: Readonly<Rfc64CatalogOwnedRowRemovalV1>,
  kept: Map<Readonly<Rfc64SemanticTransitionPreimageV1>, string>,
): Promise<void> {
  const lock = swmKaWriteLockKey(contextGraphId, undefined, removal.kaUal);
  await withKeyedLocks(writeLocks, [lock], async () => {
    const [held] = await snapshotRfc64SemanticTransitionV1(store, [transitionLocationFromRfc64RemovalV1(removal)]);
    if (held!.graphQuads.length > 0 || !semanticPreimageHasSealOfCatalogRowV1(removal, held!)) return;
    kept.set(held!, lock);
    await deleteByPatternWithoutCount(store, { graph: held!.sealMetaGraph, subject: held!.sealSubject },
      { source: 'rfc64-public-catalog-native-deactivation' });
  });
}
