// SPDX-License-Identifier: Apache-2.0
import type { Quad, QueryOptions } from '@origintrail-official/dkg-storage';
import { storeAgentProfileQuads } from '../agent-profile-updates.js';
import type { OwnAssetHost } from '../own-lifecycle-record.js';
import { settleOwnPublishesIn } from '../own-publish-settlement.js';
import { insertWithOversizeGuard, type OversizeGuardHooks } from './oversize-filter.js';
import { insertKeepingOwnAssetRecords } from './own-asset-records.js';

/**
 * Store one page of a sync, and return the rows that were stored. Three kinds
 * of rows don't go in as they are: literals over the protocol size limit
 * (OT-RFC-56) are dropped and recorded, so that the sync can pass them, profiles
 * of agents are merged, and this node's own assets keep the record it has.
 */
export async function storeSyncedPage(
  host: OwnAssetHost, quads: Quad[], recordDrops: OversizeGuardHooks['recordDrops'], options?: QueryOptions,
): Promise<Quad[]> {
  const insertRows = (rows: Quad[]) => insertWithOversizeGuard(
    kept => host.store.insert(kept, options), rows, { recordDrops }, 'durable-sync');
  const inserted = await insertKeepingOwnAssetRecords(
    host, quads, page => storeAgentProfileQuads(host.store, page, insertRows, { ...options, syncPage: true }), insertRows, options);
  await settleOwnPublishesIn(host, quads, options);
  return inserted;
}
