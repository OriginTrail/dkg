// SPDX-License-Identifier: Apache-2.0
import { ContextGraphMembershipPersistScheduler } from './context-graph-membership-persist-scheduler.js';
import { ContextGraphSubscriptionPersistScheduler } from './context-graph-subscription-persist-scheduler.js';
import type { ContextGraphSub, ContextGraphSubscriptionRecord, ContextGraphSubscriptionStore } from './dkg-agent-types.js';
import { createAbortError as asSyncFetchAbortError } from './bounded-operation.js';
import type { PersistWriteOutcome } from './keyed-persist-scheduler.js';
import { persistJoinApprovalTransaction } from './join-approval-persistence.js';
import {
  isContextGraphSubscriptionPersistenceTargetCurrent,
  projectContextGraphSubscriptionPersistence,
  projectContextGraphSubscriptionPersistenceWithSavedHosting,
  projectJoinApprovalSubscriptionRecord,
  readPreservedContextGraphCoreHosting,
} from './context-graph-subscription-policy.js';

interface RevisionState {
  latest: number;
  applied: number;
  canceled: number;
  pending: Set<number>;
}

/** The caller has already normalized the principal for the membership store. */
export type MembershipIdentity = { contextGraphId: string; principalType: string; principalId: string };
function membershipLaneKey(graph: string, type: string, principal: string): string {
  return `${graph}\0${type}\0${principal}`;
}

/**
 * One owner for durable graph intent. Existing membership coalescing lanes and
 * strict subscription lanes retain their bounds and physical write ordering.
 * A join always enters membership first, then the subscription lane, and owns
 * compensation until both writes settle. There is no additional queue or I/O.
 * Shutdown closes membership first; subscriptions stay available to admitted
 * joins and sync producers until their physical drain has finished.
 */
export class ContextGraphPersistenceCoordinator {
  private readonly membership = new ContextGraphMembershipPersistScheduler();
  private readonly subscription = new ContextGraphSubscriptionPersistScheduler();
  private readonly revisions = new Map<string, RevisionState>();

  constructor(private readonly retainRevision: (id: string) => boolean) {}

  private state(id: string): RevisionState {
    let current = this.revisions.get(id);
    if (!current) {
      current = { latest: 0, applied: 0, canceled: 0, pending: new Set<number>() };
      this.revisions.set(id, current);
    }
    return current;
  }

  revision(id: string): number | undefined { return this.revisions.get(id)?.latest; }
  revisionIds(): readonly string[] { return [...this.revisions.keys()]; }
  hasRevisionState(id: string): boolean { return this.revisions.has(id); }
  pendingSubscriptionRevisions(id: string): readonly number[] {
    return [...(this.revisions.get(id)?.pending ?? [])];
  }

  hasSubscriptionLane(id: string): boolean { return this.subscription.hasLane(id); }
  subscriptionStatus() { return this.subscription.status(); }
  membershipStatus() { return this.membership.status(); }

  reopen(): void {
    this.membership.reopen();
    this.subscription.reopenIfClosed();
  }

  closeMembershipAndDrain(): Promise<void> { return this.membership.closeAndDrain(); }
  closeSubscriptionsAndDrain(): Promise<void> { return this.subscription.closeAndDrain(); }

  /** Capture/projection is shared by strict intent and ordinary snapshots. */
  readonly projectSubscription = projectContextGraphSubscriptionPersistence;

  async persistSnapshot(
    requested: Parameters<typeof projectContextGraphSubscriptionPersistence>[0],
    store: ContextGraphSubscriptionStore,
    options: {
      revision?: number;
      acknowledge?: (persisted?: ContextGraphSubscriptionRecord) => void;
      preserveDormantHosting?: boolean;
      current(): { subscription: ContextGraphSub | undefined; syncScoped: boolean; generationCurrent: boolean };
      afterWrite(snapshot: typeof requested, persistence: ReturnType<typeof projectContextGraphSubscriptionPersistence>, targetCurrent: () => boolean): Promise<void>;
    },
  ): Promise<void> {
    const captured = requested.subscription;
    const input = { ...requested, subscription: captured && { ...captured } };
    if (this.projectSubscription(input).action === 'skip') {
      this.clearRevisionIfIdle(input.contextGraphId);
      return;
    }
    const revision = options.revision ?? this.revision(input.contextGraphId);
    const targetCurrent = (current: ReturnType<typeof options.current>) => {
      return current.generationCurrent && isContextGraphSubscriptionPersistenceTargetCurrent(
        captured, input, current.subscription,
        { revision, pendingRevisions: this.revisions.get(input.contextGraphId)?.pending, syncScoped: current.syncScoped },
      );
    };
    this.beginRevision(input.contextGraphId, options.revision);
    let completed: ReturnType<typeof projectContextGraphSubscriptionPersistence> | undefined;
    try {
      await this.enqueueSubscription(input.contextGraphId, async () => {
        const persistence = input.subscription?.coreHosted === true
          ? this.projectSubscription(input)
          : await projectContextGraphSubscriptionPersistenceWithSavedHosting(input, store, options.preserveDormantHosting);
        if (persistence.action === 'skip') return;
        const current = options.current();
        const retired = persistence.action === 'delete' && current.subscription === undefined;
        if (!retired && !targetCurrent(current)) return;
        if (persistence.action === 'delete') await store.delete(input.contextGraphId);
        else await store.save(persistence.record);
        await options.afterWrite(input, persistence, () => targetCurrent(options.current()));
        completed = persistence;
      });
      if (completed && options.acknowledge && this.claimRevision(input.contextGraphId, options.revision)) {
        options.acknowledge(completed.action === 'save' ? completed.record : undefined);
      }
    } finally {
      this.finishRevision(input.contextGraphId, options.revision);
    }
  }

  async persistStrictSubscription(input: {
    store: ContextGraphSubscriptionStore | undefined;
    contextGraphId: string;
    subscription: ContextGraphSub | undefined;
    syncScoped: boolean;
    isCurrent(): boolean;
    requireDurableMemberIntent: boolean;
    operation: string;
  }): Promise<ContextGraphSubscriptionRecord | undefined> {
    const { store, subscription: sub, contextGraphId } = input;
    if (!store) return;
    if (!sub?.subscribed && !sub?.coreHosted) {
      throw new Error(`Cannot persist context graph "${contextGraphId}" (${input.operation}): active subscription or host state is missing`);
    }
    const persistence = this.projectSubscription({ contextGraphId, subscription: sub, syncScoped: input.syncScoped });
    if (persistence.action === 'skip' && !input.requireDurableMemberIntent) return;
    if (persistence.action !== 'save' || (input.requireDurableMemberIntent && !persistence.persistMemberIntent)) {
      throw new Error(`Cannot acknowledge ${input.operation} for "${contextGraphId}": durable subscription intent or host state is missing`);
    }
    let acknowledged: ContextGraphSubscriptionRecord | undefined;
    await this.enqueueSubscription(contextGraphId, async () => {
      const hostedRecord = await readPreservedContextGraphCoreHosting(store, persistence.record);
      if (!input.isCurrent()) {
        throw asSyncFetchAbortError(new Error(
          `Context graph "${contextGraphId}" changed before its strict subscription snapshot (${input.operation}) was persisted`,
        ));
      }
      await store.save(hostedRecord);
      acknowledged = { ...hostedRecord };
    });
    return acknowledged;
  }

  async persistJoinApproval(input: Omit<Parameters<typeof persistJoinApprovalTransaction>[0], 'subscriptionRecord'> & {
    contextGraphId: string;
    subscription: Parameters<typeof projectJoinApprovalSubscriptionRecord>[1];
  }): Promise<void> {
    const { contextGraphId, subscription, membership, ...transaction } = input;
    await this.enqueueMemberSubscription(membership, () =>
      persistJoinApprovalTransaction({ ...transaction, membership,
        subscriptionRecord: projectJoinApprovalSubscriptionRecord(contextGraphId, subscription) }),
    );
  }

  async enqueueMemberSubscription(identity: MembershipIdentity, write: () => Promise<void>): Promise<void> {
    await this.enqueueMembership(identity, () => this.enqueueSubscription(identity.contextGraphId, write), { strict: true });
  }

  nextRevision(contextGraphId: string): number {
    return ++this.state(contextGraphId).latest;
  }

  cancelRevisions(contextGraphId: string, hasStore: boolean): void {
    if (!hasStore) {
      this.clearRevisionIfIdle(contextGraphId);
      return;
    }
    const state = this.state(contextGraphId);
    state.canceled = ++state.latest;
  }

  claimRevision(contextGraphId: string, revision?: number): boolean {
    if (revision == null) return false;
    const state = this.state(contextGraphId);
    if (revision <= state.canceled || revision <= state.applied) return false;
    state.applied = revision;
    return true;
  }

  private beginRevision(contextGraphId: string, revision?: number): void {
    if (revision != null) this.state(contextGraphId).pending.add(revision);
  }

  enqueueSubscription(
    contextGraphId: string,
    write: () => Promise<void>,
  ): Promise<void> {
    // The scheduler owns per-context-graph ordering, strict non-coalescing,
    // write-start timing (a microtask after admission), shutdown drain and
    // bounds; the revision state stay the cancel/supersede layer on top of
    // it. The returned promise rejects when the write (or admission) fails, so
    // an awaiting caller sees the failure. The lane keeps draining, so a failed
    // write does not stall the next one for this context graph.
    const run = this.subscription.enqueue(contextGraphId, write).then(() => undefined);
    // Idle cleanup runs after the caller's own handlers and marks a failure as
    // handled for a caller that drops the promise, as the chain tail did.
    void run.catch(() => undefined).finally(() => {
      this.clearRevisionIfIdle(contextGraphId);
    });
    return run;
  }

  enqueueMembership(
    identity: MembershipIdentity | { localOrigin: string },
    write: () => Promise<void>,
    options?: { strict?: boolean },
  ): Promise<PersistWriteOutcome> {
    const key = 'localOrigin' in identity ? `local-origin\0${identity.localOrigin}` :
      membershipLaneKey(identity.contextGraphId, identity.principalType, identity.principalId);
    return this.membership.enqueue(key, write, options);
  }

  private finishRevision(contextGraphId: string, revision?: number): void {
    if (revision == null) return;
    this.revisions.get(contextGraphId)?.pending.delete(revision);
    this.clearRevisionIfIdle(contextGraphId);
  }

  clearRevisionIfIdle(contextGraphId: string): void {
    if ((this.revisions.get(contextGraphId)?.pending.size ?? 0) > 0) return;
    if (this.subscription.hasLane(contextGraphId)) return;
    if (this.retainRevision(contextGraphId)) return;
    this.revisions.delete(contextGraphId);
  }

}
