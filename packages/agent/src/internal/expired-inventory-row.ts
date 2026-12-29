// SPDX-License-Identifier: Apache-2.0
import {
  MemoryLayer,
  createGraphKnowledgeAssetScope,
  knowledgeAssetLayerGraphUri,
  type ContextGraphIdV1,
  type EvmAddressV1,
  type SwmAuthorInventoryRowV1,
} from '@origintrail-official/dkg-core';
import {
  assertionLifecycleWriteLockKey, isVmPublishRunning, remainsOfShare, swmKaWriteLockKey, withKeyedLocks, type DKGPublisher,
} from '@origintrail-official/dkg-publisher';
import type { TripleStore } from '@origintrail-official/dkg-storage';

import { DEFAULT_SWM_TTL_MS } from '../dkg-agent-constants.js';
import { hasUnconfirmedPublish, recordsInMemory } from '../late-publish-store.js';
import { removeReturnedListedContentV1 } from './returned-listed-content.js';

type Row = Readonly<SwmAuthorInventoryRowV1>;

/** Whether an operation or a head describes the asset, or a publish of it is not finished. A failed read rejects. */
export async function listedShareIsInUseV1(
  { store, publisher }: Readonly<{ store: TripleStore; publisher: DKGPublisher }>,
  contextGraphId: ContextGraphIdV1, authorAddress: EvmAddressV1, row: Pick<Row, 'assertionCoordinate' | 'kaUal' | 'assertionVersion'>,
): Promise<boolean> {
  const name = row.assertionCoordinate;
  // Memory before the store: the record of a transaction can go from here into the store between the two.
  return recordsInMemory(store, row.kaUal).length > 0
    || isVmPublishRunning(publisher, assertionLifecycleWriteLockKey(contextGraphId, name, authorAddress))
    || await remainsOfShare(store, {
      contextGraphId, name, agentAddress: authorAddress, kaUal: row.kaUal,
      sharedMemoryGraph: knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.SharedWorkingMemory,
        createGraphKnowledgeAssetScope(row.kaUal, row.assertionVersion)),
    }) === 'in-use'
    || await hasUnconfirmedPublish(store, row.kaUal);
}

/** Which rows of an author's inventory name a share that left shared memory because its time was up. */
export interface ExpiredInventoryRowsV1 {
  /** By the time in the signed row alone. Reads nothing. */
  isDue(row: Row): boolean;
  /**
   * Whether the clean-up is through with the share, and no publish of the asset is under way. A
   * share that is only half gone, or whose content an older version stored in a form that never
   * expires, still has its rows in shared memory and is not gone. Content that only an old list
   * has brought back goes here, and with it the seal of that list. A failed read rejects.
   */
  isGone(row: Row): Promise<boolean>;
}

/**
 * The row is asked and not the asset's lifecycle record: the name of an expired share may be in use
 * for a new draft by now, and the old row still stops the author's catalog. Undefined on a node
 * where shares do not expire.
 */
export function expiredInventoryRowsV1(
  node: Readonly<{
    store: TripleStore; publisher: DKGPublisher; writeLocks: Map<string, Promise<void>>; sharedMemoryTtlMs: number | undefined;
  }>,
  contextGraphId: ContextGraphIdV1,
  authorAddress: EvmAddressV1,
): ExpiredInventoryRowsV1 | undefined {
  const { store } = node;
  const ttl = node.sharedMemoryTtlMs ?? DEFAULT_SWM_TTL_MS;
  if (!(ttl > 0)) return undefined;
  const isInUse = (row: Row) => listedShareIsInUseV1(node, contextGraphId, authorAddress, row);
  return {
    isDue: row => Number(row.sharedAt) < Date.now() - ttl,
    // Asked again under the lock that every share and the clean-up take, so that no share can come in between.
    isGone: async row => !await isInUse(row) && withKeyedLocks(node.writeLocks, [swmKaWriteLockKey(contextGraphId, undefined, row.kaUal)],
      async () => !await isInUse(row) && removeReturnedListedContentV1(store, contextGraphId, authorAddress, row)),
  };
}
