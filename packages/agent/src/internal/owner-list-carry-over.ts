// SPDX-License-Identifier: Apache-2.0
/**
 * Registration of a public context graph starts a new list of the author's
 * shares. What was shared before is carried over from the owner-signed list.
 * This file says what became of a row that could not simply be prepared again,
 * and how often a carry-over that did not work is tried again.
 */
import {
  type Logger,
  MemoryLayer,
  createGraphKnowledgeAssetScope,
  createOperationContext,
  knowledgeAssetLayerGraphUri,
  type ContextGraphIdV1,
  type EvmAddressV1,
  type SwmAuthorInventoryRowV1,
} from '@origintrail-official/dkg-core';
import {
  remainsOfShare,
  resolvePublishedKnowledgeAssetWorkspaceHead,
  type WorkspacePublicSnapshotStore,
} from '@origintrail-official/dkg-publisher';
import { GraphManager, type TripleStore } from '@origintrail-official/dkg-storage';
import type { DKGAgent } from '../dkg-agent.js';
import type { ExpiredInventoryRowsV1 } from './expired-inventory-row.js';
import { catalogRepairDiagnosticV1 } from '../rfc64/catalog-repair-diagnostics-v1.js';
import { resolveRfc64InventoryWorkspaceCatalogAssetV1 } from '../rfc64/swm-catalog-durable-asset-resolver-v1.js';

/** Why a row of the former list could not be prepared for the new one. */
export type UnpreparedOwnerListRowReason =
  | 'vm-confirmed' | 'missing-seal' | 'workspace-mismatch' | 'policy-mismatch' | 'uncommitted';

/**
 * - `ended`: published, replaced by a newer version, shared for fewer readers
 *   than a public list may have, or gone from shared memory. The row stays off.
 * - `here`: this node holds exactly what the row names, so the row goes over.
 *   That includes a Core that keeps the copy it signed for after the share has
 *   ended: its row has not ended until that copy has gone.
 * - `unclear`: anything else, for example a share that is only half here.
 */
export type OwnerListRowState = 'ended' | 'here' | 'unclear';

export async function judgeUnpreparedOwnerListRow(request: Readonly<{
  store: TripleStore;
  publicSnapshotStore?: WorkspacePublicSnapshotStore;
  contextGraphId: ContextGraphIdV1;
  authorAddress: EvmAddressV1;
  row: Readonly<SwmAuthorInventoryRowV1>;
  reason: UnpreparedOwnerListRowReason;
  signal?: AbortSignal;
}>): Promise<OwnerListRowState> {
  const { store, contextGraphId, authorAddress, row, reason } = request;
  // With 'policy-mismatch' the share is still here, but it is not for everybody, so a public list must not name it.
  if (reason === 'vm-confirmed' || reason === 'policy-mismatch') return 'ended';
  const { kaUal, assertionVersion } = row;
  const head = await resolvePublishedKnowledgeAssetWorkspaceHead({
    store, graphManager: new GraphManager(store), contextGraphId, kaUal,
  });
  if (head === undefined) {
    const remains = await remainsOfShare(store, {
      contextGraphId, name: row.assertionCoordinate, agentAddress: authorAddress, kaUal,
      sharedMemoryGraph: knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.SharedWorkingMemory,
        createGraphKnowledgeAssetScope(kaUal, assertionVersion)),
    });
    return remains === 'nothing' ? 'ended' : 'unclear';
  }
  const newer = BigInt(head.assertionVersion) - BigInt(assertionVersion);
  if (newer !== 0n) return newer > 0n ? 'ended' : 'unclear';
  if (head.access.accessPolicy !== 'public') return 'ended';
  // The head may name another operation than the row: when another node publishes the asset and this one signs
  // for it, the copy is stored once more, and if the chain refuses the publish, the head goes on naming that copy.
  // The list has one row for each asset, so no other row stands for the share. What counts is the content.
  try {
    await resolveRfc64InventoryWorkspaceCatalogAssetV1({
      store, contextGraphId, authorAddress, row, laneKind: 'public',
      publicSnapshotStore: request.publicSnapshotStore, signal: request.signal,
    });
    return 'here';
  } catch (error) {
    if (catalogRepairDiagnosticV1(error).kind === 'integrity') return 'unclear';
    throw error;
  }
}

/**
 * Unclear rows whose share has expired can be content that an old list brought
 * back: nothing describes it, and no clean-up would remove it. That goes here.
 * It takes the write lock of each asset, so call it without the lock of a list.
 * True when a share is gone now, so that another look at the rows is worth it.
 */
export async function endReturnedOwnerListRows(
  expired: ExpiredInventoryRowsV1 | undefined, unclear: readonly Readonly<SwmAuthorInventoryRowV1>[], signal?: AbortSignal,
): Promise<boolean> {
  let ended = false;
  for (const row of unclear) {
    signal?.throwIfAborted();
    // A share that was cut short looks the same, so only the time in the row tells them apart.
    if (expired?.isDue(row) && await expired.isGone(row)) ended = true;
  }
  return ended;
}

/** For the log: which share holds the others back, and what helps. */
export function unclearOwnerListRowsMessage(unclear: readonly Readonly<SwmAuthorInventoryRowV1>[]): string {
  return `${unclear.length} share(s) are not on this node as the list names them, first "${unclear[0]!.assertionCoordinate}". `
    + 'Share it again under the same name, which can put it right. If that is refused, the others may go over once it has expired';
}

const FIRST_PAUSE_MS = 60_000;
const LONGEST_PAUSE_MS = 10 * 60_000;

interface Pause { readonly failures: number; readonly retryAtMs: number; readonly reason: string }
const pausesByAgent = new WeakMap<object, Map<string, Pause>>();

/**
 * Carry the former lists over. Every refresh of the graph's authority asks for
 * it, about once a minute. A first failure rejects while the caller has quick
 * retries left. After those, this resolves, so that the caller still asks its
 * peers for their lists, and the next tries come after 1, 2, 4, 8 and then
 * every 10 minutes, so that a repaired cause does not wait long.
 * The log has one warning for each reason, not one for each try.
 */
export async function carryOverOwnerLists(
  agent: DKGAgent,
  request: Readonly<{ contextGraphId: string; key: string; quickRetryLeft: boolean; signal: AbortSignal; log: Logger }>,
): Promise<void> {
  const { contextGraphId, key, signal } = request;
  let pauses = pausesByAgent.get(agent);
  if (pauses === undefined) pausesByAgent.set(agent, pauses = new Map());
  const previous = pauses.get(key);
  if (previous !== undefined && Date.now() < previous.retryAtMs) return;
  try {
    await agent.promoteRfc64OwnerSignedSwmInventoriesV1(contextGraphId, signal);
    pauses.delete(key);
  } catch (error) {
    if (signal.aborted || (previous === undefined && request.quickRetryLeft)) throw error;
    const failures = (previous?.failures ?? 0) + 1;
    const pauseMs = Math.min(FIRST_PAUSE_MS * 2 ** (failures - 1), LONGEST_PAUSE_MS);
    const reason = error instanceof Error ? error.message : String(error);
    pauses.set(key, { failures, retryAtMs: Date.now() + pauseMs, reason });
    const message = `The shares made in "${contextGraphId}" before its registration are not on the author's new list yet: `
      + `${reason}. Trying again in ${pauseMs / 60_000} min, and later at least every ${LONGEST_PAUSE_MS / 60_000} min`;
    request.log[previous?.reason === reason ? 'debug' : 'warn'](createOperationContext('system'), message);
  }
}
