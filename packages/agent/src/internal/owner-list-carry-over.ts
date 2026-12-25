// SPDX-License-Identifier: Apache-2.0
/**
 * Registration of a public context graph starts a new list of the author's
 * shares. What was shared before is carried over from the owner-signed list.
 * This file says which of its rows no longer have a share, and how often a
 * carry-over that did not work is tried again.
 */
import {
  type Logger,
  MemoryLayer,
  createGraphKnowledgeAssetScope,
  createOperationContext,
  knowledgeAssetLayerGraphUri,
  type EvmAddressV1,
  type SwmAuthorInventoryRowV1,
} from '@origintrail-official/dkg-core';
import {
  isShareGone,
  resolvePublishedKnowledgeAssetWorkspaceHead,
  workspaceHeadIncludesShareOperationId,
} from '@origintrail-official/dkg-publisher';
import { GraphManager, type TripleStore } from '@origintrail-official/dkg-storage';
import type { DKGAgent } from '../dkg-agent.js';

/** Why a row of the former list could not be prepared for the new one. */
export type UnpreparedOwnerListRowReason =
  | 'vm-confirmed' | 'missing-seal' | 'workspace-mismatch' | 'policy-mismatch' | 'uncommitted';

/**
 * Whether the share that a row of the former list names has ended: published,
 * replaced by a later share, or gone from shared memory. A later share has a
 * row of its own. A share that is still here, or only half gone, has not ended.
 */
export async function ownerListShareEnded(
  store: TripleStore,
  contextGraphId: string,
  agentAddress: EvmAddressV1,
  row: Readonly<SwmAuthorInventoryRowV1>,
  reason: UnpreparedOwnerListRowReason,
): Promise<boolean> {
  if (reason === 'vm-confirmed' || reason === 'policy-mismatch') return true;
  const { kaUal, assertionVersion, shareOperationId } = row;
  const head = await resolvePublishedKnowledgeAssetWorkspaceHead({
    store, graphManager: new GraphManager(store), contextGraphId, kaUal,
  });
  if (head !== undefined) {
    const newer = BigInt(head.assertionVersion) - BigInt(assertionVersion);
    return newer > 0n || (newer === 0n && !workspaceHeadIncludesShareOperationId(head, shareOperationId));
  }
  return isShareGone(store, {
    contextGraphId, name: row.assertionCoordinate, agentAddress, kaUal,
    sharedMemoryGraph: knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.SharedWorkingMemory,
      createGraphKnowledgeAssetScope(kaUal, assertionVersion)),
  });
}

const FIRST_PAUSE_MS = 60_000;
const LONGEST_PAUSE_MS = 60 * 60_000;

interface Pause { readonly failures: number; readonly retryAtMs: number; readonly reason: string }
const pausesByAgent = new WeakMap<object, Map<string, Pause>>();

/**
 * Carry the former lists over. Every refresh of the graph's authority asks for
 * it, about once a minute. A first failure rejects while the caller has quick
 * retries left. After those, this resolves, so that the caller still asks its
 * peers for their lists, and the next tries come after 1, 2, 4 ... 60 minutes.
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
      + `${reason}. Trying again in ${pauseMs / 60_000} min, then after longer pauses`;
    request.log[previous?.reason === reason ? 'debug' : 'warn'](createOperationContext('system'), message);
  }
}
