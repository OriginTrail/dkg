// SPDX-License-Identifier: Apache-2.0
import {
  MemoryLayer,
  createGraphKnowledgeAssetScope,
  knowledgeAssetLayerGraphUri,
  type ContextGraphIdV1,
  type EvmAddressV1,
  type SwmAuthorInventoryRowV1,
} from '@origintrail-official/dkg-core';
import { assertionLifecycleWriteLockKey, isShareGone, isVmPublishRunning, type DKGPublisher } from '@origintrail-official/dkg-publisher';
import type { TripleStore } from '@origintrail-official/dkg-storage';

import { DEFAULT_SWM_TTL_MS } from '../dkg-agent-constants.js';
import { hasUnconfirmedPublish } from '../late-publish-record.js';

type Row = Readonly<SwmAuthorInventoryRowV1>;

/** Which rows of an author's inventory name a share that left shared memory because its time was up. */
export interface ExpiredInventoryRowsV1 {
  /** By the time in the signed row alone. Reads nothing. */
  isDue(row: Row): boolean;
  /**
   * Whether the clean-up is through with the share, and no publish of the asset is under way. A
   * share that is only half gone, or whose content an older version stored in a form that never
   * expires, still has its rows in shared memory and is not gone. A failed read rejects.
   */
  isGone(row: Row): Promise<boolean>;
}

/**
 * The row is asked and not the asset's lifecycle record: the name of an expired share may be in use
 * for a new draft by now, and the old row still stops the author's catalog. Undefined on a node
 * where shares do not expire.
 */
export function expiredInventoryRowsV1(
  node: Readonly<{ store: TripleStore; publisher: DKGPublisher; sharedMemoryTtlMs: number | undefined }>,
  contextGraphId: ContextGraphIdV1,
  authorAddress: EvmAddressV1,
): ExpiredInventoryRowsV1 | undefined {
  const { store, publisher } = node;
  const ttl = node.sharedMemoryTtlMs ?? DEFAULT_SWM_TTL_MS;
  if (!(ttl > 0)) return undefined;
  return {
    isDue: row => Number(row.sharedAt) < Date.now() - ttl,
    isGone: async (row) => {
      const name = row.assertionCoordinate;
      if (isVmPublishRunning(publisher, assertionLifecycleWriteLockKey(contextGraphId, name, authorAddress))) return false;
      return await isShareGone(store, {
        contextGraphId, name, agentAddress: authorAddress, kaUal: row.kaUal,
        sharedMemoryGraph: knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.SharedWorkingMemory,
          createGraphKnowledgeAssetScope(row.kaUal, row.assertionVersion)),
      }) && !await hasUnconfirmedPublish(store, row.kaUal);
    },
  };
}
