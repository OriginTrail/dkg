// SPDX-License-Identifier: Apache-2.0
import { contextGraphMetaUri, MemoryLayer, type GraphKnowledgeAssetScope } from '@origintrail-official/dkg-core';
import { tryWithKeyedLocks, withKeyedLocks, swmKaWriteLockKey } from './keyed-lock.js';
import { assertionLifecycleWriteLockKey } from './store-write-locks.js';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import { VM_CURRENT_ASSERTION_PRED, WM_CURRENT_ASSERTION_PRED, SWM_CURRENT_ASSERTION_PRED, RESERVED_UAL_PRED, readConfirmedGraphKnowledgeAssetMetadataEnvelope, toHex, withMaterializationLock } from './metadata.js';
import { workspaceHeadIncludesShareOperationId } from './workspace-operation-equivalence.js';
import type { KnowledgeAssetWorkspaceHead } from './workspace-resolution.js';

export interface QueuedPublicationTarget {
  readonly contextGraphId: string;
  readonly name: string;
  readonly agentAddress: string;
  readonly subGraphName?: string;
  readonly targetMetaGraphUri?: string;
  readonly graphScope: GraphKnowledgeAssetScope;
  readonly shareOperationId: string;
}

export interface SupersededRecovery {
  readonly onBusy: () => never;
  readonly checkDeadline: () => void;
}

/** Recovery owns the queue claim. It cannot enqueue behind either writer. */
export async function withQueuedShareLocks(
  locks: Map<string, Promise<void>>, target: QueuedPublicationTarget,
  work: () => Promise<void>, recovery?: SupersededRecovery,
): Promise<void> {
  const { contextGraphId, subGraphName, name, agentAddress, graphScope } = target;
  const lifecycle = assertionLifecycleWriteLockKey(contextGraphId, name, agentAddress, subGraphName);
  const asset = swmKaWriteLockKey(contextGraphId, subGraphName, graphScope.ual);
  if (!recovery) return withKeyedLocks(locks, [lifecycle], () => withKeyedLocks(locks, [asset], work));
  recovery.checkDeadline();
  const result = await tryWithKeyedLocks(locks, [lifecycle, asset], work);
  if (!result.acquired) recovery.onBusy();
}

// A version alone does not identify a share. Accept every equivalent alias.
export function supersedesPublication(
  head: KnowledgeAssetWorkspaceHead, version: bigint, shareOperationId?: string,
): boolean {
  const current = BigInt(head.assertionVersion);
  return current > version || (current === version && shareOperationId !== undefined
    && !workspaceHeadIncludesShareOperationId(head, shareOperationId));
}

/** The clear removes the head that proves two share IDs equivalent.
 * Retain the confirmed alias for the subsequent locked lifecycle checks. */
export function publishedShareState(
  head: KnowledgeAssetWorkspaceHead | undefined, version: bigint, queuedId: string, claimedId?: string,
): { preserve: boolean; alias?: string } {
  if (head && supersedesPublication(head, version, queuedId)) return { preserve: true };
  if (claimedId === undefined || claimedId === queuedId) return { preserve: false };
  if (!head || BigInt(head.assertionVersion) !== version || !workspaceHeadIncludesShareOperationId(head, claimedId)) {
    return { preserve: true };
  }
  return { preserve: false, alias: claimedId };
}

export function queuedStamp(
  target: QueuedPublicationTarget,
  current: { root: string; prior?: string; newerRoot?: string; newerVersion?: bigint; newerShare: boolean; headVersion?: string },
  value: (predicate: string) => string | undefined, retirementOnly = false,
): { preserve: boolean; archive?: boolean } | undefined {
  const { root, prior, newerRoot, newerVersion, newerShare, headVersion } = current;
  const bare = (hex?: string) => hex?.replace(/^0x/i, '').toLowerCase();
  const vm = bare(value(VM_CURRENT_ASSERTION_PRED));
  const wm = bare(value(WM_CURRENT_ASSERTION_PRED));
  const layer = value('http://dkg.io/ontology/memoryLayer');
  const preserve = newerShare || layer === MemoryLayer.WorkingMemory || (wm !== undefined && wm !== bare(root));
  if (!newerRoot) return vm && vm !== bare(prior) && vm !== bare(root) ? undefined : { preserve };
  const reserved = value(RESERVED_UAL_PRED);
  const published = value('http://dkg.io/ontology/publishedUal');
  if ((reserved && reserved !== target.graphScope.ual) || (published && published !== target.graphScope.ual)) {
    if (retirementOnly) return;
    throw new Error('Cannot repair the named lifecycle of a different publication');
  }
  // An update can restore an old root. A pointer alone also cannot prove
  // retirement finished if the last clear failed after the pointer write.
  const pending = layer === MemoryLayer.SharedWorkingMemory && wm === bare(root);
  const retry = layer === MemoryLayer.VerifiableMemory && vm === newerRoot
    && (wm === undefined || wm === bare(root));
  const direct = (pending || retry) && headVersion !== undefined && BigInt(headVersion) === newerVersion
    && value('http://dkg.io/ontology/shareOperationId') === target.shareOperationId
    && bare(value(SWM_CURRENT_ASSERTION_PRED)) === bare(root);
  if (retirementOnly && (!direct || (!reserved && !published))) return;
  if (!direct && vm === newerRoot) return;
  if (!reserved && !published) throw new Error('Cannot verify the name of the superseding publication');
  return { preserve: preserve && !direct, archive: direct };
}

/**
 * A later version can restore an earlier payload, so the named root alone
 * cannot order confirmations. Keep the durable version stable through the stamp.
 */
export function withCurrentConfirmation(
  store: TripleStore, target: QueuedPublicationTarget, root: string, write: (newerRoot?: string, newerVersion?: bigint) => Promise<void>,
  recovery?: SupersededRecovery,
): Promise<void> {
  const { contextGraphId, subGraphName, graphScope: { ual, assertionVersion } } = target;
  const targetMetaGraphUri = target.targetMetaGraphUri ?? contextGraphMetaUri(contextGraphId);
  return withMaterializationLock(targetMetaGraphUri, ual, async () => {
    const result = await readConfirmedGraphKnowledgeAssetMetadataEnvelope(store, { contextGraphId, ual, targetMetaGraphUri });
    if (recovery) {
      recovery.checkDeadline();
      // The old transaction cannot authorize writing its version over the new
      // one. Only resume an exact retirement backed by a newer local proof.
      if (result.state !== 'confirmed' || result.envelope.subGraphName !== subGraphName
        || BigInt(result.envelope.assertionVersion) <= BigInt(assertionVersion)) return;
    }
    if (result.state !== 'confirmed' || result.envelope.subGraphName !== subGraphName) {
      throw new Error('Cannot verify confirmed publication before updating its lifecycle');
    }
    const current = BigInt(result.envelope.assertionVersion);
    if (current > BigInt(assertionVersion)) return write(toHex(result.envelope.merkleRoot), current);
    if (current !== BigInt(assertionVersion) || toHex(result.envelope.merkleRoot) !== root.replace(/^0x/i, '').toLowerCase()) {
      throw new Error('Confirmed version or content differs from the queued publication');
    }
    await write();
  }, { onBusy: recovery?.onBusy });
}
