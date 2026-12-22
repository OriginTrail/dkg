// SPDX-License-Identifier: Apache-2.0
import type { PersistedNameBinding } from './context-graph-persisted-name-aliases.js';
import type { ContextGraphSub, ContextGraphSubInput } from './dkg-agent-types.js';
import type { ContextGraphSubscriptionRollbackSlotRelease } from './context-graph-subscription-authority-recovery.js';
import { coexistingMember, projectContextGraphWireAdoption, normalizeContextGraphSubscriptionTransition,
  projectContextGraphSubscriptionPersistence, contextGraphSubscriptionRowsEqual,
  retainsInactiveContextGraphBinding } from './context-graph-subscription-policy.js';

export type SubscriptionCommit =
  | { action: 'ordinary'; next: ContextGraphSubInput; options?: ContextGraphSubscriptionWriteOptions }
  | { action: 'host'; hosted: import('./core-hosted-public-cg-record-decision.js').HostedTarget };

export type ContextGraphSubscriptionWriteOptions = Readonly<{
  persist?: boolean;
  updateRehydrationStatus?: boolean;
  preserveAdmittedWireBinding?: boolean;
  deferWireAdoption?: boolean;
  rollbackSlotRelease?: ContextGraphSubscriptionRollbackSlotRelease;
  retireNamePlaceholder?: boolean;
}>;

export type SubscriptionWriteResult = Readonly<{
  subscription: ContextGraphSub;
  adoptedWire: Readonly<PersistedNameBinding> | undefined;
}>;

interface SubscriptionWrite {
  contextGraphId: string;
  previous: ContextGraphSub | undefined;
  next: ContextGraphSubInput;
  replacement?: import('./context-graph-binding-state.js').AuthoritativeBindingTransition;
  hostingBlockedBy?: (id: string) => boolean;
  wireOnlySubscription: { localId: string; subscription: ContextGraphSub } | null;
  localWireId: string;
  /** Pure canonical hash normalization supplied by the existing identity owner. */
  normalizeWireId(hash: string): string;
  syncScoped: boolean;
  options?: ContextGraphSubscriptionWriteOptions;
}

function wireAdoption({ next, options, wireOnlySubscription, localWireId, normalizeWireId }:
  Omit<SubscriptionWrite, 'contextGraphId' | 'previous' | 'syncScoped'>) {
  const explicit = next.onChainHash === undefined ? undefined : normalizeWireId(next.onChainHash);
  return projectContextGraphWireAdoption(next, options?.deferWireAdoption ? undefined : wireOnlySubscription?.subscription,
    localWireId, explicit);
}

/** Deterministic projection only: no collection writes, effects, retained plan or replay API.
 * The lifecycle consumes these facts synchronously in its complete write operation. */
export function projectContextGraphSubscriptionWrite(input: SubscriptionWrite) {
  const { contextGraphId, previous, wireOnlySubscription, localWireId, normalizeWireId, options, next } = input;
  const adoption = wireAdoption(input);
  const adoptsWireOnlySubscription = adoption.adopts;
  const normalizedNext = normalizeContextGraphSubscriptionTransition(previous, adoption.next);
  if (input.replacement) {
    normalizedNext.onChainId = input.replacement.current.onChainId;
    if (input.replacement.progress === 'restart') normalizedNext.lastReconciledOrdinal = 0;
  }
  const previousWireId = previous?.onChainHash
    ? normalizeWireId(previous.onChainHash)
    : localWireId;
  const nextOnChainHash = normalizedNext.onChainHash
    ? normalizeWireId(normalizedNext.onChainHash)
    : undefined;
  const nextWireId = nextOnChainHash ?? localWireId;
  const nextRow: ContextGraphSub = {
    ...normalizedNext,
    ...(normalizedNext.onChainHash === nextOnChainHash ? {} : { onChainHash: nextOnChainHash }),
  };
  // A write that changes nothing keeps the stored row. Work in flight holds
  // that object to learn of a change, and a repeated subscribe is not one.
  // A caller that hands the stored row itself back may have changed it in
  // place; what it changed cannot be told, so that write is a new row.
  const canonicalNext = previous !== undefined && next !== previous
    && contextGraphSubscriptionRowsEqual(previous, nextRow)
    ? previous
    : nextRow;
  const predecessor = adoptsWireOnlySubscription
    ? { ...wireOnlySubscription!.subscription, id: wireOnlySubscription!.localId } : undefined;
  // Enrichment above does not imply transfer of membership. Once recorded,
  // every ordinary host refresh must keep the same wire owner as the ACK.
  const custody = !predecessor ? { kind: 'none' } as const
    : input.hostingBlockedBy?.(predecessor.id) ? { kind: 'defer' } as const
    : coexistingMember(canonicalNext, predecessor) ? { kind: 'keep' } as const
    : { kind: 'retire', predecessor } as const;
  const retainsInactiveBinding = retainsInactiveContextGraphBinding(previous, canonicalNext);
  return {
    subscription: canonicalNext, custody,
    previousWireId, nextWireId, retainsInactiveBinding,
    refreshesHost: previous?.coreHosted === true && canonicalNext.coreHosted === true && !canonicalNext.subscribed
      && previous.onChainId === canonicalNext.onChainId && previousWireId === nextWireId,
    continuesLine: previous !== undefined && canonicalNext !== previous
      && previous.subscribed === canonicalNext.subscribed
      && (previous.coreHosted === true) === (canonicalNext.coreHosted === true),
    requestsNameResolution: (canonicalNext.subscribed === true || canonicalNext.coreHosted === true)
      && previous?.subscribed !== true && previous?.coreHosted !== true,
    reconcilesResponsibility: previous === undefined
      || previous.subscribed !== canonicalNext.subscribed || previous.coreHosted !== canonicalNext.coreHosted
      || previous.onChainId !== canonicalNext.onChainId || previous.metaSynced !== canonicalNext.metaSynced,
    persistence: projectContextGraphSubscriptionPersistence({ contextGraphId, subscription: canonicalNext,
      syncScoped: input.syncScoped, preserveInactiveIntent: options?.persist !== true && retainsInactiveBinding
        && previous?.subscribed !== true && previous?.coreHosted !== true }),
  } as const;
}

/** Options for subscribing this node to one context graph. */
export interface ContextGraphSubscribeOptions {
  trackSyncScope?: boolean;
  persist?: boolean;
  deferSharedMemoryGossipSubscribe?: boolean;
  /** Internal activation transaction: wire retirement belongs to its commit. */
  deferWireAdoption?: boolean;
  syncMode?: 'on-demand' | 'always-on';
  /** Authoritative numeric slot established by the admission owner. */
  onChainId?: string;
  /** Authenticated name commitment belonging to the numeric slot. */
  onChainHash?: string;
}

/** Internal network teardown options; explicit unsubscribe owns intent replacement. */
export interface ContextGraphUnsubscribeOptions {
  persist?: boolean;
  updateRehydrationStatus?: boolean;
  rollbackSlotRelease?: ContextGraphSubscriptionRollbackSlotRelease;
  supersededBy?: string;
}
