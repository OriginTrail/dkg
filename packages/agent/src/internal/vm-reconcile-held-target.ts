// SPDX-License-Identifier: Apache-2.0

/**
 * Whether a VM reconcile pass may go on after its graph's row was stored again.
 *
 * A pass takes the graph's subscription row and binding as they are when it
 * starts. While a node joins a graph, others store that row several times: the
 * scan of the local store adds the graph's name, the scan of the chain confirms
 * the on-chain id the pass already works with, and a catch-up that ends marks
 * the graph as synced. None of this changes what the pass does, and a pass that
 * stopped for it began again after a wait, several times in the first minute.
 *
 * Every other change still ends the pass at its next check: an unsubscribe, a
 * deleted and renewed subscription, another on-chain id or name hash, other
 * members, metadata that is no longer confirmed or awaited again, and any field
 * added later.
 */

import {
  localContextGraphIdMatchesCommittedNameHash, type ContextGraphBindingState, type ContextGraphBindingTarget,
} from '../context-graph-binding-state.js';
import {
  contextGraphSubscriptionRowsEqual, contextGraphSubscriptionSyncPremisesEqual, isContextGraphSubscriptionStoredAgain,
} from '../context-graph-subscription-policy.js';
import type { ContextGraphSub } from '../dkg-agent-types.js';

/** What a pass does not depend on. Its progress is guarded by the identity of the graph's cursor. */
const withoutBookkeeping = (row: ContextGraphSub): ContextGraphSub => ({
  ...row, name: undefined, synced: false, sharedMemorySynced: undefined, lastReconciledOrdinal: undefined,
  // Compared on its own below: it may be confirmed while the pass runs, not lost.
  metaSynced: undefined,
  pendingMeta: row.pendingMeta === true,
});

/** `current` is the graph's row now, and `target` what the pass started with. */
export function vmReconcileSubscriptionTargetHolds(
  bindings: Pick<ContextGraphBindingState, 'targetStillCurrent' | 'targetConfirmed'>,
  localCgId: string,
  current: ContextGraphSub | undefined,
  target: ContextGraphBindingTarget & { readonly sub: ContextGraphSub },
): boolean {
  if (current === undefined) return false;
  const confirmed = bindings.targetConfirmed(localCgId, current, target);
  if (!confirmed && !bindings.targetStillCurrent(localCgId, current, target)) return false;
  if (current === target.sub) return true;
  if (!isContextGraphSubscriptionStoredAgain(target.sub, current)) return false;
  if (target.sub.metaSynced === true && current.metaSynced !== true) return false;
  let captured = target.sub;
  if (confirmed && target.bindingKind === 'reverse-name-hash') {
    // The confirmation stores the id and the name hash that the pass resolved for itself.
    // An exchange of the pass that confirmed it by itself stores the id alone.
    captured = {
      ...captured, onChainId: target.onChainId,
      onChainHash: captured.onChainHash ?? (current.onChainHash === undefined ? undefined : target.nameHash),
    };
  } else if (
    captured.onChainHash === undefined && current.onChainHash !== undefined
    && localContextGraphIdMatchesCommittedNameHash(localCgId, current.onChainHash, () => false)
  ) {
    // A subscribe that knew the id stored it without the name hash, and the scan of
    // the chain adds it. It is the hash of the name the pass works under all along.
    captured = { ...captured, onChainHash: current.onChainHash };
  }
  return contextGraphSubscriptionRowsEqual(withoutBookkeeping(captured), withoutBookkeeping(current));
}

/**
 * Whether an exchange with a peer still has the row and binding it began with,
 * as every store of an asset demands it. Stricter than what the pass itself
 * needs: when metadata or an on-chain id is confirmed while an asset is being
 * stored, that store stops. The peer did nothing wrong then, so the attempt
 * must not count against it, and the pass is asked again shortly.
 */
export function vmExchangePremises(
  bindings: Pick<ContextGraphBindingState, 'capture' | 'isGenerationCurrent'>,
  localCgId: string,
  row: () => ContextGraphSub | undefined,
): () => boolean {
  const captured = row();
  const generation = bindings.capture(localCgId);
  return () => {
    const current = row();
    return bindings.isGenerationCurrent(localCgId, generation) && (current === captured
      || (isContextGraphSubscriptionStoredAgain(captured, current)
        && contextGraphSubscriptionSyncPremisesEqual(captured, current)));
  };
}

/**
 * Save the pass's progress in the graph's row, on the row that is stored when
 * the save is done. False when the pass no longer holds and nothing was noted.
 */
export async function saveVmReconcileProgress(input: {
  readonly watermark: number;
  readonly row: () => ContextGraphSub | undefined;
  readonly holds: () => boolean;
  readonly save: (row: ContextGraphSub, isCurrent: () => boolean) => Promise<void>;
}): Promise<boolean> {
  for (;;) {
    const row = input.row();
    if (row === undefined || !input.holds()) return false;
    const isCurrent = () => input.holds() && input.row() === row;
    try {
      await input.save({ ...row, lastReconciledOrdinal: input.watermark }, isCurrent);
    } catch (error) {
      // The row was stored again before this one was saved: save the new one.
      if (input.row() === row || !input.holds()) throw error;
      continue;
    }
    if (!isCurrent()) continue;
    row.lastReconciledOrdinal = input.watermark;
    return true;
  }
}
