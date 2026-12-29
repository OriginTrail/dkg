// SPDX-License-Identifier: Apache-2.0

/**
 * A listed asset that this node does not write to shared memory: it holds a
 * later share of the asset, or one that it publishes at the moment, or this very
 * share has expired here. The author's node may keep its shares longer, and the
 * row then stays on the list, so each new list would bring the expired content
 * back. The row counts as applied each time. A share that the author makes
 * again has a new seal and is written.
 */
import type { TripleStore } from '@origintrail-official/dkg-storage';

import type { ListedArrivalsForReceiverV1 } from '../rfc64/listed-arrival-store-v1.js';
import { applyWithoutWriteV1, keepLaterShareThanListedV1 } from './later-share-than-listed.js';
import type { LeftForPublishV1, ListsBesideOpenPublishV1 } from './lists-beside-open-publish.js';

/**
 * How the row counts as applied, or undefined if its content has to be written;
 * its arrival is noted then. What waits for a publish goes into `left`: a later
 * round brings it, and it arrives only then. The caller holds the asset's write lock, as the
 * clean-up does when it removes the content.
 */
export async function leaveListedAssetOutV1<Evidence>(
  { store, listedArrivals, openPublishes }: Readonly<{
    store: TripleStore; listedArrivals?: ListedArrivalsForReceiverV1; openPublishes?: Pick<ListsBesideOpenPublishV1, 'keepsPlace'>;
  }>,
  scope: Parameters<typeof applyWithoutWriteV1<Evidence>>[0],
  held: Parameters<typeof applyWithoutWriteV1<Evidence>>[1],
  kept: Parameters<typeof applyWithoutWriteV1<Evidence>>[2],
  left: Pick<LeftForPublishV1, 'listed'>,
  listed: Parameters<typeof applyWithoutWriteV1<Evidence>>[3] & Readonly<{ projectionMetadata: Readonly<{ kaUal: string }> }>,
): Promise<ReturnType<typeof applyWithoutWriteV1<Evidence>> | undefined> {
  const { kaUal } = listed.projectionMetadata;
  const share = [scope.contextGraphId, kaUal, listed.row.sealDigest] as const;
  if (listedArrivals?.hasExpired(...share)) return applyWithoutWriteV1(scope, held, kept, listed);
  const applied = await keepLaterShareThanListedV1(store, scope, held, kept, listed);
  if (applied !== undefined) return applied;
  if (await openPublishes?.keepsPlace(scope, kaUal, held, listed.row)) {
    left.listed.push(kaUal);
    return applyWithoutWriteV1(scope, held, kept, listed);
  }
  listedArrivals?.noteArrival(...share);
  return undefined;
}
